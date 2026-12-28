import { Cartesian3, Matrix4 } from '@cesium/core';
import {
  DestructionMaterialStore,
  GPU_DESTRUCTION_MATERIAL_TABLE_BYTES,
} from '../../../shared/destruction/DestructionMaterialProtocol.js';
import { extractOrthonormalEnuBasis } from '../../../shared/rigidBody/RigidBodyFrame.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../gpu/buffers/GpuBufferManager.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import nativeGlassOitInsertCode from '../../gpu/shaderLibrary/nativeGlassOitInsert.wgsl';
import pcgHashCode from '../../gpu/shaderLibrary/pcgHash.wgsl';
import quaternionCode from '../../gpu/shaderLibrary/quaternion.wgsl';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import sceneWindSampleCode from '../../gpu/shaderLibrary/sceneWindSample.wgsl';
import type { SceneWindHub } from '../wind/SceneWindHub.js';
import glassCollectCode from '../virtualGeometry/shaders/nativeGlassCollect.wgsl';
import archLightingCode from '../virtualGeometry/unified/shaders/common/naniteArchLighting.wgsl';
import gpuShatterCommonCode from './shaders/gpuShatterCommon.wgsl';
import computeCode from './shaders/gpuShatterCompute.wgsl';
import renderCode from './shaders/gpuShatterRender.wgsl';
import streamlineCode from './shaders/gpuVortexStreamlines.wgsl';
import fullyOccludedCode from '../occlusion/shaders/fullyOccluded.wgsl';
import visibilityCode from './shaders/gpuShatterVisibility.wgsl';

const STAGE_VERTEX = 1;
const STAGE_FRAGMENT = 2;
const STAGE_COMPUTE = 4;

export const GPU_SHATTER_MAX_SHARDS = 262144;
export const MASS_DESTRUCTION_UNIFORM_BYTES = 240;
const GPU_SHATTER_SHARD_MASK = GPU_SHATTER_MAX_SHARDS - 1;
const SPAWN_QUEUE_CAPACITY = 16384;
const SPAWN_QUEUE_BYTES = 16 + SPAWN_QUEUE_CAPACITY * 64;
const POOL_HEADER_BYTES = 16;
const SHARD_STRIDE_BYTES = 80;
const TEMPLATE_COUNT = 10;
const VERTS_PER_TEMPLATE = 60;
const STREAMLINE_VERTS_PER_RIBBON = 90;
const INDIRECT_ARGS_BYTES = 32;
const TEMPLATE_VERT_FLOATS = 8;
const STEP_PARAMS_BYTES = 32;
const RENDER_FRAME_BYTES = 176;
const VIS_FRAME_BYTES = 512;
const READBACK_INTERVAL_FRAMES = 10;

export interface GpuShatterStats {
  readonly spawnedPanels: number;
  readonly activeShards: number;
  readonly airborneShards: number;
  readonly maxShards: number;
}

export interface GpuShatterSimFrame {
  readonly programLabel: string;
  readonly uniformBuffer: GPUBuffer;
  readonly uniformByteLength: number;
  readonly timeSeconds: number;
  readonly fixedStepSeconds: number;
  readonly lastSubSteps: number;
  readonly didStepThisFrame: boolean;
  readonly originEcef: readonly [number, number, number] | undefined;
  readonly paused: boolean;
  readonly sleeping: boolean;
}

interface GpuShatterReadbackSlot {
  backing: ManagedBufferBacking;
  state: 'idle' | 'encoded' | 'mapping';
  generation: number;
  deferredRelease: boolean;
}

const SHATTER_WIND_STUB_WGSL = /* wgsl */ `
fn gsEvalSceneWindEnu(_posEnu: vec3f, _basis: EnuBasis) -> vec4f {
  return vec4f(0.0, 0.0, 0.0, 0.0);
}
`;

const SHATTER_WIND_HUB_ADAPTER_WGSL = /* wgsl */ `
fn gsEvalSceneWindEnu(posEnu: vec3f, basis: EnuBasis) -> vec4f {
  if (mzWind.windMeta.z == 0u && (mzWind.windMeta.x & 1u) == 0u) {
    return vec4f(0.0, 0.0, 0.0, 0.0);
  }
  let wp = mzWindFromSourceLocal(posEnu);
  let s = mzSampleSceneWind(wp);
  let velEnu = vec3f(
    dot(s.velocityEcefMps, basis.east),
    dot(s.velocityEcefMps, basis.north),
    dot(s.velocityEcefMps, basis.up)
  );
  return vec4f(velEnu, s.fluidWeight);
}
`;
const SHATTER_WIND_CONSUMER_ID = 'GpuShatterPass';

interface GpuShatterResources {
  readonly device: GPUDevice;
  readonly computeLayout: GPUBindGroupLayout;
  readonly visibilityLayout: GPUBindGroupLayout;
  readonly renderLayout: GPUBindGroupLayout;
  readonly streamlineLayout: GPUBindGroupLayout;
  readonly emptyLayout: GPUBindGroupLayout;
  readonly collectLayout: GPUBindGroupLayout;
  readonly emptyBindGroup: GPUBindGroup;
  readonly spawnPipeline: GPUComputePipeline;
  readonly stepPipeline: GPUComputePipeline;
  readonly visibilityPipeline: GPUComputePipeline;
  windStepPipeline: GPUComputePipeline | undefined;
  windStepLayout: GPUBindGroupLayout | undefined;
  readonly renderVertModule: GPUShaderModule;
  readonly glassCollectModule: GPUShaderModule;
  readonly streamlineModule: GPUShaderModule;
  readonly glassPipelines: Map<GPUTextureFormat, GPURenderPipeline>;
  readonly streamlinePipelines: Map<GPUTextureFormat, GPURenderPipeline>;
  readonly spawnQueue: ManagedBufferBacking;
  readonly poolHeader: ManagedBufferBacking;
  readonly shards: ManagedBufferBacking;
  readonly visibleIds: ManagedBufferBacking;
  readonly indirectArgs: ManagedBufferBacking;
  readonly templateVerts: ManagedBufferBacking;
  readonly stepParams: ManagedBufferBacking;
  readonly renderFrame: ManagedBufferBacking;
  readonly visFrame: ManagedBufferBacking;
  readonly materialTable: ManagedBufferBacking;
  readonly renderBindGroup: GPUBindGroup;
  readonly visBindGroups: Map<GPUTextureView, GPUBindGroup>;
  readonly readbacks: [GpuShatterReadbackSlot, GpuShatterReadbackSlot];
  computeBindGroup: GPUBindGroup | undefined;
  streamlineBindGroup: GPUBindGroup | undefined;
  cachedUniformBuffer: GPUBuffer | undefined;
  cachedUniformSize: number;
}

/** 10 sharp asymmetric convex 2D glass shard silhouettes (triangles, jagged wedges, acute pentagons, splinters). */
const SHARD_POLYGONS: readonly (readonly (readonly [number, number])[])[] = [
  // 0: Long acute dagger triangle
  [
    [0.0, 0.54],
    [-0.3, -0.44],
    [0.24, -0.32],
  ],
  // 1: Asymmetric wide-base sharp shard triangle
  [
    [0.12, 0.52],
    [-0.44, -0.34],
    [0.36, -0.42],
  ],
  // 2: Slender diagonal glass splinter
  [
    [-0.14, 0.56],
    [-0.24, -0.48],
    [0.22, -0.26],
  ],
  // 3: Irregular oblique quad wedge
  [
    [-0.12, 0.52],
    [-0.42, 0.04],
    [-0.14, -0.48],
    [0.36, -0.18],
  ],
  // 4: Sharp kite-like shattered pane shard
  [
    [0.06, 0.54],
    [-0.36, 0.14],
    [-0.08, -0.5],
    [0.38, 0.06],
  ],
  // 5: Truncated radial glass sector
  [
    [-0.18, 0.48],
    [-0.4, -0.32],
    [0.32, -0.44],
    [0.26, 0.34],
  ],
  // 6: Jagged 5-sided fracture shard
  [
    [0.02, 0.52],
    [-0.36, 0.24],
    [-0.32, -0.32],
    [0.18, -0.48],
    [0.4, 0.08],
  ],
  // 7: Broad angular core glass piece
  [
    [-0.16, 0.46],
    [-0.44, -0.08],
    [-0.08, -0.48],
    [0.42, -0.22],
    [0.32, 0.32],
  ],
  // 8: Narrow bent fracture strip
  [
    [-0.08, 0.56],
    [-0.26, 0.08],
    [-0.14, -0.52],
    [0.22, -0.34],
    [0.2, 0.24],
  ],
  // 9: Skewed razor shard
  [
    [0.22, 0.52],
    [-0.34, 0.18],
    [-0.38, -0.36],
    [0.28, -0.42],
  ],
];

/**
 * Build 10 thin 3D sharp glass shard templates (front face, back face, and beveled crystalline cut edges),
 * padded uniformly to 60 vertices per template so all 65,536 shards render in a single `drawIndirect` call.
 */
export function buildSharpGlassShardTemplates(): Float32Array {
  const data = new Float32Array(TEMPLATE_COUNT * VERTS_PER_TEMPLATE * TEMPLATE_VERT_FLOATS);
  const pushVert = (
    baseOffset: number,
    cursor: number,
    x: number,
    y: number,
    z: number,
    kind: number,
    nx: number,
    ny: number,
    nz: number,
    degen: number
  ): number => {
    if (cursor >= VERTS_PER_TEMPLATE) {
      return cursor;
    }
    const o = baseOffset + cursor * TEMPLATE_VERT_FLOATS;
    data[o] = x;
    data[o + 1] = y;
    data[o + 2] = z;
    data[o + 3] = kind;
    data[o + 4] = nx;
    data[o + 5] = ny;
    data[o + 6] = nz;
    data[o + 7] = degen;
    return cursor + 1;
  };

  for (let t = 0; t < TEMPLATE_COUNT; t++) {
    const poly = SHARD_POLYGONS[t]!;
    const n = poly.length;
    const baseOffset = t * VERTS_PER_TEMPLATE * TEMPLATE_VERT_FLOATS;
    let cursor = 0;

    // Front face (+Z, exterior glass)
    const p0 = poly[0]!;
    for (let i = 1; i < n - 1; i++) {
      const a = poly[i]!;
      const b = poly[i + 1]!;
      cursor = pushVert(baseOffset, cursor, p0[0], p0[1], 0.5, 0, 0, 0, 1, 0);
      cursor = pushVert(baseOffset, cursor, a[0], a[1], 0.5, 0, 0, 0, 1, 0);
      cursor = pushVert(baseOffset, cursor, b[0], b[1], 0.5, 0, 0, 0, 1, 0);
    }

    // Back face (-Z, exterior glass)
    for (let i = 1; i < n - 1; i++) {
      const a = poly[i]!;
      const b = poly[i + 1]!;
      cursor = pushVert(baseOffset, cursor, p0[0], p0[1], -0.5, 0, 0, 0, -1, 0);
      cursor = pushVert(baseOffset, cursor, b[0], b[1], -0.5, 0, 0, 0, -1, 0);
      cursor = pushVert(baseOffset, cursor, a[0], a[1], -0.5, 0, 0, 0, -1, 0);
    }

    // Side fracture cross-section edges (surfaceKind = 1 -> sparkling crystalline cut edge)
    for (let i = 0; i < n; i++) {
      const a = poly[i]!;
      const b = poly[(i + 1) % n]!;
      const ex = b[0] - a[0];
      const ey = b[1] - a[1];
      const len = Math.hypot(ex, ey) || 1;
      const nx = ey / len;
      const ny = -ex / len;
      cursor = pushVert(baseOffset, cursor, a[0], a[1], 0.5, 1, nx, ny, 0, 0);
      cursor = pushVert(baseOffset, cursor, a[0], a[1], -0.5, 1, nx, ny, 0, 0);
      cursor = pushVert(baseOffset, cursor, b[0], b[1], -0.5, 1, nx, ny, 0, 0);
      cursor = pushVert(baseOffset, cursor, a[0], a[1], 0.5, 1, nx, ny, 0, 0);
      cursor = pushVert(baseOffset, cursor, b[0], b[1], -0.5, 1, nx, ny, 0, 0);
      cursor = pushVert(baseOffset, cursor, b[0], b[1], 0.5, 1, nx, ny, 0, 0);
    }

    // Pad remaining slots with degenerate sentinel triangles (hardware-culled in vertex shader).
    while (cursor < VERTS_PER_TEMPLATE) {
      cursor = pushVert(baseOffset, cursor, 0, 0, 0, 0, 0, 0, 1, 1);
    }
  }
  return data;
}

/**
 * Pure-GPU 65,536-shard instanced glass shatter pool driven directly by `NaniteFeatureTransformPass` spawn events.
 * Zero CPU mesh slicing and 1 `drawIndirect` call feeding `NativeGlassOit` with per-shard dynamic/static TAA separation.
 */
export class GpuShatterPass {
  private readonly _manager: GpuBufferManager;
  private _gpu: GpuShatterResources | undefined;
  private _windHub: SceneWindHub | undefined;
  private _destroyed = false;
  private _hasSession = false;
  private _needsClear = false;
  private _clearEncodedThisFrame = false;
  private _hasSteppedOnce = false;
  private _hadSpawnThisFrame = false;
  private _generation = 1;
  private _frameSerial = 1;
  private _framesSinceReadback = 0;
  private _spawnedPanels = 0;
  private _activeShards = 0;
  private _airborneShards = 0;
  private _graceFramesAfterSpawn = 0;
  private _fallbackSimTime = 0;
  private _fallbackLastWallMs = 0;
  private _fallbackAccumulator = 0;
  private _pendingMaterialTable: Float32Array | undefined;
  private readonly _stepParamsF32 = new Float32Array(STEP_PARAMS_BYTES / 4);
  private readonly _stepParamsU32 = new Uint32Array(this._stepParamsF32.buffer);
  private readonly _renderFrameF32 = new Float32Array(RENDER_FRAME_BYTES / 4);
  private readonly _visFrameF32 = new Float32Array(VIS_FRAME_BYTES / 4);
  private readonly _visFrameU32 = new Uint32Array(this._visFrameF32.buffer);
  private readonly _tmpHigh: [number, number, number] = [0, 0, 0];
  private readonly _tmpLow: [number, number, number] = [0, 0, 0];
  private readonly _tmpAnchorHigh: [number, number, number] = [0, 0, 0];
  private readonly _tmpAnchorLow: [number, number, number] = [0, 0, 0];
  private readonly _tmpOrigin = new Cartesian3();
  private readonly _tmpEast = new Cartesian3();
  private readonly _tmpNorth = new Cartesian3();
  private readonly _tmpUp = new Cartesian3();
  private readonly _tmpEnu = new Matrix4();
  private readonly _pendingRelease: ManagedBufferBacking[] = [];

  constructor(private readonly _backend: WebGPUBackend) {
    const manager = _backend.buffers;
    if (manager === undefined) {
      throw new Error('GpuShatterPass requires an initialized Backend buffer manager.');
    }
    this._manager = manager;
  }

  get hasActiveSession(): boolean {
    return !this._destroyed && this._hasSession;
  }

  get spawnQueueBuffer(): GPUBuffer | undefined {
    return this._gpu?.spawnQueue.resource.resource ?? undefined;
  }

  /** Attach or detach the Scene-Worker `SceneWindHub` for `@group(1)` aerodynamic shard coupling (0 extra storage buffers). */
  setWindHub(windHub: SceneWindHub | undefined): void {
    if (this._windHub === windHub) {
      return;
    }
    this._windHub?.releaseConsumerBinding(SHATTER_WIND_CONSUMER_ID);
    this._windHub = windHub;
    if (this._gpu !== undefined) {
      this._gpu.windStepPipeline = undefined;
      this._gpu.windStepLayout = undefined;
    }
  }

  getStats(): GpuShatterStats {
    return Object.freeze({
      spawnedPanels: this._spawnedPanels,
      activeShards: this._activeShards,
      airborneShards: this._airborneShards,
      maxShards: GPU_SHATTER_MAX_SHARDS,
    });
  }

  /** Lazily allocate GPU pool buffers and compute/render pipelines when a mass-destruction session starts. */
  ensureReady(): GPUBuffer {
    if (this._destroyed) {
      throw new Error('GpuShatterPass is destroyed.');
    }
    if (this._gpu === undefined) {
      this._gpu = this._initGpu();
    }
    this._hasSession = true;
    return this._gpu.spawnQueue.resource.resource!;
  }

  /** Upload packed 256 x 32B GPU destruction MaterialTable (zero per-frame overhead, synced only on material edits). */
  uploadMaterialTable(data: Float32Array): void {
    if (this._destroyed || data.byteLength !== GPU_DESTRUCTION_MATERIAL_TABLE_BYTES) {
      return;
    }
    const copy = new Float32Array(data.length);
    copy.set(data);
    this._pendingMaterialTable = copy;
    const gpu = this._gpu;
    if (gpu !== undefined) {
      gpu.device.queue.writeBuffer(
        gpu.materialTable.resource.resource!,
        0,
        copy.buffer,
        copy.byteOffset,
        copy.byteLength
      );
    }
  }

  /** Reset all 262,144 shards, counters, and indirect draw counts back to zero. */
  clear(): void {
    this._generation++;
    this._spawnedPanels = 0;
    this._activeShards = 0;
    this._airborneShards = 0;
    this._graceFramesAfterSpawn = 0;
    this._fallbackSimTime = 0;
    this._fallbackLastWallMs = 0;
    this._fallbackAccumulator = 0;
    this._framesSinceReadback = 0;
    this._hasSession = false;
    this._hasSteppedOnce = false;
    this._hadSpawnThisFrame = false;
    if (this._gpu !== undefined) {
      this._gpu.computeBindGroup = undefined;
      this._gpu.streamlineBindGroup = undefined;
      this._gpu.cachedUniformBuffer = undefined;
      this._gpu.cachedUniformSize = 0;
      this._needsClear = true;
      this._clearEncodedThisFrame = false;
    }
  }

  /**
   * P1-6: Execute pending clear strictly BEFORE `NaniteFeatureTransformPass` emits same-frame spawn events
   * so resetting a shatter session never wipes newly written spawnQueue entries.
   */
  encodePendingReset(encoder: GPUCommandEncoder): void {
    const gpu = this._gpu;
    if (gpu === undefined || this._destroyed || !this._needsClear || this._clearEncodedThisFrame) {
      return;
    }
    this._clearEncodedThisFrame = true;
    encoder.clearBuffer(gpu.spawnQueue.resource.resource!, 0, 4);
    encoder.clearBuffer(gpu.poolHeader.resource.resource!, 0, POOL_HEADER_BYTES);
    encoder.clearBuffer(gpu.indirectArgs.resource.resource!, 4, 4);
    encoder.clearBuffer(gpu.indirectArgs.resource.resource!, 20, 4);
    encoder.clearBuffer(gpu.shards.resource.resource!);
  }

  /** Upload camera High/Low matrices and Float64 ENU anchor frame for the upcoming OIT glass & streamline render pass. */
  prepareFrame(
    view: FrameView,
    hdrScale: number,
    originEcef: readonly [number, number, number],
    simTimeSeconds = 0
  ): void {
    const gpu = this._gpu;
    if (gpu === undefined || !this._hasSession || this._destroyed) {
      return;
    }
    const f = this._renderFrameF32;
    for (let i = 0; i < 16; i++) {
      f[i] = view.relativeViewProjection[i]!;
    }
    if (view.positionHigh !== undefined && view.positionLow !== undefined) {
      f[16] = view.positionHigh[0]!;
      f[17] = view.positionHigh[1]!;
      f[18] = view.positionHigh[2]!;
      f[19] = 0;
      f[20] = view.positionLow[0]!;
      f[21] = view.positionLow[1]!;
      f[22] = view.positionLow[2]!;
      f[23] = 0;
    } else {
      encodePositionHighLow(
        view.positionWC.x,
        view.positionWC.y,
        view.positionWC.z,
        this._tmpHigh,
        this._tmpLow
      );
      f[16] = this._tmpHigh[0]!;
      f[17] = this._tmpHigh[1]!;
      f[18] = this._tmpHigh[2]!;
      f[19] = 0;
      f[20] = this._tmpLow[0]!;
      f[21] = this._tmpLow[1]!;
      f[22] = this._tmpLow[2]!;
      f[23] = 0;
    }

    encodePositionHighLow(
      originEcef[0],
      originEcef[1],
      originEcef[2],
      this._tmpAnchorHigh,
      this._tmpAnchorLow
    );
    f[24] = this._tmpAnchorHigh[0]!;
    f[25] = this._tmpAnchorHigh[1]!;
    f[26] = this._tmpAnchorHigh[2]!;
    f[27] = 0;
    f[28] = this._tmpAnchorLow[0]!;
    f[29] = this._tmpAnchorLow[1]!;
    f[30] = this._tmpAnchorLow[2]!;
    f[31] = 0;

    extractOrthonormalEnuBasis(
      originEcef,
      this._tmpEast,
      this._tmpNorth,
      this._tmpUp,
      this._tmpOrigin,
      this._tmpEnu
    );
    f[32] = this._tmpEast.x;
    f[33] = this._tmpEast.y;
    f[34] = this._tmpEast.z;
    f[35] = hdrScale;
    f[36] = this._tmpNorth.x;
    f[37] = this._tmpNorth.y;
    f[38] = this._tmpNorth.z;
    f[39] = simTimeSeconds;
    f[40] = this._tmpUp.x;
    f[41] = this._tmpUp.y;
    f[42] = this._tmpUp.z;
    f[43] = 0;

    gpu.device.queue.writeBuffer(gpu.renderFrame.resource.resource!, 0, f);
  }

  /**
   * Consume newly emitted shatter events from `NaniteFeatureTransformPass` and advance all active shards
   * in the same GPU command encoder (zero CPU round-trip). Skips compute passes when idle/settled.
   */
  encodeCompute(encoder: GPUCommandEncoder, simFrame: GpuShatterSimFrame | undefined): void {
    const gpu = this._gpu;
    if (gpu === undefined || this._destroyed) {
      return;
    }
    this._hadSpawnThisFrame = false;
    if (this._needsClear && !this._clearEncodedThisFrame) {
      this.encodePendingReset(encoder);
    }
    if (!this._hasSession) {
      return;
    }

    if (
      simFrame === undefined ||
      simFrame.uniformByteLength < MASS_DESTRUCTION_UNIFORM_BYTES
    ) {
      return;
    }

    if (
      gpu.computeBindGroup === undefined ||
      gpu.streamlineBindGroup === undefined ||
      gpu.cachedUniformBuffer !== simFrame.uniformBuffer ||
      gpu.cachedUniformSize !== simFrame.uniformByteLength
    ) {
      gpu.computeBindGroup = gpu.device.createBindGroup({
        layout: gpu.computeLayout,
        entries: [
          { binding: 0, resource: { buffer: gpu.stepParams.resource.resource! } },
          {
            binding: 1,
            resource: { buffer: simFrame.uniformBuffer, offset: 0, size: MASS_DESTRUCTION_UNIFORM_BYTES },
          },
          { binding: 2, resource: { buffer: gpu.spawnQueue.resource.resource! } },
          { binding: 3, resource: { buffer: gpu.poolHeader.resource.resource! } },
          { binding: 4, resource: { buffer: gpu.shards.resource.resource! } },
          { binding: 5, resource: { buffer: gpu.visibleIds.resource.resource! } },
          { binding: 6, resource: { buffer: gpu.indirectArgs.resource.resource! } },
          { binding: 7, resource: { buffer: gpu.materialTable.resource.resource! } },
        ],
      });
      gpu.streamlineBindGroup = gpu.device.createBindGroup({
        layout: gpu.streamlineLayout,
        entries: [
          { binding: 0, resource: { buffer: gpu.renderFrame.resource.resource! } },
          {
            binding: 1,
            resource: { buffer: simFrame.uniformBuffer, offset: 0, size: MASS_DESTRUCTION_UNIFORM_BYTES },
          },
        ],
      });
      gpu.cachedUniformBuffer = simFrame.uniformBuffer;
      gpu.cachedUniformSize = simFrame.uniformByteLength;
    }

    const nowMs = performance.now();
    const fixedDt = Math.max(simFrame.fixedStepSeconds, 1 / 240);
    let stepTime = simFrame.timeSeconds;
    let subSteps = 0;
    if (simFrame.paused) {
      this._fallbackLastWallMs = nowMs;
    } else if (simFrame.didStepThisFrame) {
      subSteps = simFrame.lastSubSteps;
      stepTime = simFrame.timeSeconds;
      this._fallbackSimTime = simFrame.timeSeconds + subSteps * fixedDt;
      this._fallbackLastWallMs = nowMs;
      this._fallbackAccumulator = 0;
      this._graceFramesAfterSpawn = READBACK_INTERVAL_FRAMES + 4;
    } else if (this._airborneShards > 0 || this._graceFramesAfterSpawn > 0) {
      // Keep airborne 3D shards falling cleanly under gravity even after parent FeatureTransformProgram auto-sleeps.
      if (this._graceFramesAfterSpawn > 0) {
        this._graceFramesAfterSpawn--;
      }
      if (this._fallbackLastWallMs <= 0) {
        this._fallbackLastWallMs = nowMs;
        this._fallbackSimTime = Math.max(this._fallbackSimTime, simFrame.timeSeconds);
      }
      const wallDt = Math.min(0.05, Math.max(0, (nowMs - this._fallbackLastWallMs) * 0.001));
      this._fallbackLastWallMs = nowMs;
      this._fallbackAccumulator += wallDt;
      let steps = Math.floor(this._fallbackAccumulator / fixedDt);
      if (steps > 4) {
        steps = 4;
        this._fallbackAccumulator = 0;
      } else if (steps > 0) {
        this._fallbackAccumulator -= steps * fixedDt;
      }
      stepTime = this._fallbackSimTime;
      subSteps = steps;
      this._fallbackSimTime += steps * fixedDt;
    }

    // Keep streamline shader clock synchronized with the post-step simulation time.
    const clockTime = Math.max(simFrame.timeSeconds, this._fallbackSimTime);
    if (this._renderFrameF32[39] !== clockTime) {
      this._renderFrameF32[39] = clockTime;
      gpu.device.queue.writeBuffer(gpu.renderFrame.resource.resource!, 39 * 4, this._renderFrameF32, 39, 1);
    }

    this._stepParamsF32[0] = stepTime;
    this._stepParamsF32[1] = fixedDt;
    this._stepParamsF32[2] = subSteps;
    this._stepParamsF32[3] = GPU_SHATTER_MAX_SHARDS;
    this._stepParamsU32[4] = subSteps >>> 0;
    this._stepParamsU32[5] = GPU_SHATTER_SHARD_MASK;
    this._stepParamsU32[6] = ++this._frameSerial >>> 0;
    this._stepParamsU32[7] = 0; // normal mode
    gpu.device.queue.writeBuffer(gpu.stepParams.resource.resource!, 0, this._stepParamsF32);

    const needSpawn = simFrame.didStepThisFrame;
    this._hadSpawnThisFrame = needSpawn;
    const needStep =
      needSpawn ||
      subSteps > 0 ||
      this._airborneShards > 0 ||
      this._graceFramesAfterSpawn > 0 ||
      !this._hasSteppedOnce ||
      (!simFrame.paused && !simFrame.sleeping);
    if (!needStep) {
      // Zero-dispatch idle/sleeping fast path: settled shards keep their GPU state untouched;
      // Phase C3 visibility cull still culls settled shards against Final HZB (H2) every frame.
      return;
    }
    this._hasSteppedOnce = true;

    // Zero per-frame active/airborne counters strictly on the command timeline (indirectArgs[1] is owned by C3 visibility).
    encoder.clearBuffer(gpu.poolHeader.resource.resource!, 8, 8);

    const windHub = this._windHub;
    const useSceneWind = windHub !== undefined && !windHub.destroyed && windHub.configuration.enabled;
    let windBindGroup: GPUBindGroup | undefined;
    let activeStepPipeline = gpu.stepPipeline;
    if (useSceneWind) {
      const originEcef = simFrame.originEcef ?? windHub.configuration.anchorEcef;
      let axisX: readonly [number, number, number] = [1, 0, 0];
      let axisY: readonly [number, number, number] = [0, 1, 0];
      let axisZ: readonly [number, number, number] = [0, 0, 1];
      if (simFrame.originEcef !== undefined) {
        extractOrthonormalEnuBasis(
          simFrame.originEcef,
          this._tmpEast,
          this._tmpNorth,
          this._tmpUp,
          this._tmpOrigin,
          this._tmpEnu
        );
        axisX = [this._tmpEast.x, this._tmpEast.y, this._tmpEast.z];
        axisY = [this._tmpNorth.x, this._tmpNorth.y, this._tmpNorth.z];
        axisZ = [this._tmpUp.x, this._tmpUp.y, this._tmpUp.z];
      }
      const windBinding = windHub.writeConsumerUniform(SHATTER_WIND_CONSUMER_ID, 'compute', {
        originEcef,
        axisX,
        axisY,
        axisZ,
      });
      windBindGroup = windBinding.bindGroup;
      activeStepPipeline = this._getWindStepPipeline(gpu, windBinding.bindGroupLayout);
    }

    const pass = encoder.beginComputePass({ label: 'gpuShatter.spawnAndStep' });
    pass.setBindGroup(0, gpu.computeBindGroup);
    if (simFrame.didStepThisFrame) {
      pass.setPipeline(gpu.spawnPipeline);
      pass.dispatchWorkgroups(SPAWN_QUEUE_CAPACITY / 64, 1, 1);
    }
    if (windBindGroup !== undefined) {
      pass.setBindGroup(1, windBindGroup);
    }
    pass.setPipeline(activeStepPipeline);
    pass.dispatchWorkgroups(GPU_SHATTER_MAX_SHARDS / 64, 1, 1);
    pass.end();

    if (++this._framesSinceReadback >= READBACK_INTERVAL_FRAMES) {
      const slot = gpu.readbacks.find((s) => s.state === 'idle');
      if (slot !== undefined) {
        this._framesSinceReadback = 0;
        encoder.copyBufferToBuffer(
          gpu.poolHeader.resource.resource!,
          0,
          slot.backing.resource.resource!,
          0,
          POOL_HEADER_BYTES
        );
        slot.state = 'encoded';
        slot.generation = this._generation;
      }
    }
  }

  /**
   * Phase C3: Frustum + Final HZB (H2) visibility cull & workgroup compaction into `visibleIds` + `indirectArgs[1]`.
   * Executes strictly AFTER R4 Post opaque depth settles and BEFORE Glass OIT Collect (3 storage buffers <= 8).
   */
  encodeVisibilityCull(
    encoder: GPUCommandEncoder,
    finalHzbView: GPUTextureView,
    depthWidth: number,
    depthHeight: number,
    hzbEnabled = true
  ): void {
    const gpu = this._gpu;
    if (gpu === undefined || !this._hasSession || this._destroyed) {
      return;
    }
    // Always reset shard instanceCount (leaving vertexCount=60 and streamline args +16..+31 intact).
    encoder.clearBuffer(gpu.indirectArgs.resource.resource!, 4, 4);

    // Skip 4096-workgroup visibility sweep when zero shards have been spawned yet.
    if (
      this._activeShards === 0 &&
      this._spawnedPanels === 0 &&
      this._graceFramesAfterSpawn === 0 &&
      !this._hadSpawnThisFrame
    ) {
      return;
    }

    const rf = this._renderFrameF32;
    const vf = this._visFrameF32;
    const vu = this._visFrameU32;
    for (let i = 0; i < 32; i++) {
      vf[i] = rf[i]!;
    }
    vf[32] = rf[32]!;
    vf[33] = rf[33]!;
    vf[34] = rf[34]!;
    vf[35] = 1 / Math.max(1, depthWidth);
    vf[36] = rf[36]!;
    vf[37] = rf[37]!;
    vf[38] = rf[38]!;
    vf[39] = 1 / Math.max(1, depthHeight);
    vf[40] = rf[40]!;
    vf[41] = rf[41]!;
    vf[42] = rf[42]!;
    vf[43] = 0;
    vu[44] = GPU_SHATTER_MAX_SHARDS >>> 0;
    vu[45] = hzbEnabled ? 1 : 0;
    vu[46] = 0;
    vu[47] = 0;
    gpu.device.queue.writeBuffer(gpu.visFrame.resource.resource!, 0, vf);

    let bg = gpu.visBindGroups.get(finalHzbView);
    if (bg === undefined) {
      if (gpu.visBindGroups.size >= 4) {
        gpu.visBindGroups.clear();
      }
      bg = gpu.device.createBindGroup({
        label: 'gpuShatter.visBindGroup',
        layout: gpu.visibilityLayout,
        entries: [
          { binding: 0, resource: finalHzbView },
          { binding: 1, resource: { buffer: gpu.visFrame.resource.resource! } },
          { binding: 2, resource: { buffer: gpu.shards.resource.resource! } },
          { binding: 3, resource: { buffer: gpu.visibleIds.resource.resource! } },
          { binding: 4, resource: { buffer: gpu.indirectArgs.resource.resource! } },
        ],
      });
      gpu.visBindGroups.set(finalHzbView, bg);
    }

    const pass = encoder.beginComputePass({ label: 'gpuShatter.visibilityCull' });
    pass.setPipeline(gpu.visibilityPipeline);
    pass.setBindGroup(0, bg);
    pass.dispatchWorkgroups(GPU_SHATTER_MAX_SHARDS / 64, 1, 1);
    pass.end();
  }

  /** Render all active GPU sharp glass shards and 3D vortex streamlines into NativeGlassOit via drawIndirect. */
  encodeGlass(pass: GPURenderPassEncoder, colorFormat: GPUTextureFormat, oitBindGroup: GPUBindGroup): void {
    const gpu = this._gpu;
    if (gpu === undefined || !this._hasSession || this._destroyed) {
      return;
    }
    pass.setPipeline(this._getGlassPipeline(gpu, colorFormat));
    pass.setBindGroup(0, gpu.renderBindGroup);
    pass.setBindGroup(1, gpu.emptyBindGroup);
    pass.setBindGroup(2, gpu.emptyBindGroup);
    pass.setBindGroup(3, oitBindGroup);
    pass.drawIndirect(gpu.indirectArgs.resource.resource!, 0);

    if (gpu.streamlineBindGroup !== undefined) {
      pass.setPipeline(this._getStreamlinePipeline(gpu, colorFormat));
      pass.setBindGroup(0, gpu.streamlineBindGroup);
      pass.setBindGroup(1, gpu.emptyBindGroup);
      pass.setBindGroup(2, gpu.emptyBindGroup);
      pass.setBindGroup(3, oitBindGroup);
      pass.drawIndirect(gpu.indirectArgs.resource.resource!, 16);
    }
  }

  /** Trigger non-blocking telemetry readback after submission and release retired buffers. */
  settle(submitted: boolean): void {
    if (submitted && this._clearEncodedThisFrame) {
      this._needsClear = false;
    }
    this._clearEncodedThisFrame = false;
    const gpu = this._gpu;
    if (gpu !== undefined) {
      for (let i = 0; i < gpu.readbacks.length; i++) {
        const slot = gpu.readbacks[i]!;
        if (slot.state === 'encoded') {
          if (submitted && !this._destroyed) {
            this._startReadback(slot);
          } else {
            slot.state = 'idle';
          }
        }
      }
    }
    if ((submitted || this._destroyed) && this._pendingRelease.length > 0) {
      for (let i = 0; i < this._pendingRelease.length; i++) {
        this._manager.releaseBacking(this._pendingRelease[i]!);
      }
      this._pendingRelease.length = 0;
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._hasSession = false;
    this._windHub?.releaseConsumerBinding(SHATTER_WIND_CONSUMER_ID);
    this._windHub = undefined;
    this._generation++;
    const gpu = this._gpu;
    this._gpu = undefined;
    if (gpu !== undefined) {
      this._pendingRelease.push(
        gpu.spawnQueue,
        gpu.poolHeader,
        gpu.shards,
        gpu.visibleIds,
        gpu.indirectArgs,
        gpu.templateVerts,
        gpu.stepParams,
        gpu.renderFrame,
        gpu.visFrame,
        gpu.materialTable
      );
      for (let i = 0; i < gpu.readbacks.length; i++) {
        const slot = gpu.readbacks[i]!;
        if (slot.state === 'mapping') {
          slot.deferredRelease = true;
        } else {
          this._pendingRelease.push(slot.backing);
        }
      }
    }
    this.settle(true);
  }

  private _startReadback(slot: GpuShatterReadbackSlot): void {
    const buffer = slot.backing.resource.resource!;
    const expectedGen = slot.generation;
    slot.state = 'mapping';
    void buffer
      .mapAsync(1 /* GPUMapMode.READ */, 0, POOL_HEADER_BYTES)
      .then(
        () => {
          let spawnedPanels = 0;
          let activeShards = 0;
          let airborneShards = 0;
          try {
            const words = new Uint32Array(buffer.getMappedRange(0, POOL_HEADER_BYTES));
            spawnedPanels = words[1]!;
            activeShards = words[2]!;
            airborneShards = words[3]!;
          } finally {
            buffer.unmap();
          }
          if (!this._destroyed && expectedGen === this._generation) {
            this._spawnedPanels = spawnedPanels;
            this._activeShards = activeShards;
            this._airborneShards = airborneShards;
          }
        },
        () => {}
      )
      .finally(() => {
        slot.state = 'idle';
        if (slot.deferredRelease) {
          slot.deferredRelease = false;
          this._manager.releaseBacking(slot.backing);
        }
      });
  }

  private _initGpu(): GpuShatterResources {
    const device = this._backend.device;
    const alloc = (label: string, size: number, usage: GPUBufferUsageFlags): ManagedBufferBacking => {
      const res = this._manager.tryCreateBacking({ label, size: Math.max(16, size), usage });
      if ('reason' in res) {
        throw new RangeError(`GpuShatterPass allocation rejected (${label}): ${res.reason}`);
      }
      return res;
    };

    const computeLayout = device.createBindGroupLayout({
      label: 'gpuShatter.computeLayout',
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 6, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 7, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
      ],
    });
    const visibilityLayout = device.createBindGroupLayout({
      label: 'gpuShatter.visibilityLayout',
      entries: [
        { binding: 0, visibility: STAGE_COMPUTE, texture: { sampleType: 'unfilterable-float' } },
        { binding: 1, visibility: STAGE_COMPUTE, buffer: { type: 'uniform' } },
        { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const renderLayout = device.createBindGroupLayout({
      label: 'gpuShatter.renderLayout',
      entries: [
        { binding: 0, visibility: STAGE_VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: STAGE_VERTEX, buffer: { type: 'read-only-storage' } },
      ],
    });
    const streamlineLayout = device.createBindGroupLayout({
      label: 'gpuShatter.streamlineLayout',
      entries: [
        { binding: 0, visibility: STAGE_VERTEX, buffer: { type: 'uniform' } },
        { binding: 1, visibility: STAGE_VERTEX, buffer: { type: 'uniform' } },
      ],
    });
    const emptyLayout = device.createBindGroupLayout({ label: 'gpuShatter.emptyLayout', entries: [] });
    const collectLayout = device.createBindGroupLayout({
      label: 'gpuShatter.oitCollectLayout',
      entries: [
        { binding: 0, visibility: STAGE_FRAGMENT, buffer: { type: 'storage' } },
        { binding: 1, visibility: STAGE_FRAGMENT, buffer: { type: 'storage' } },
        { binding: 2, visibility: STAGE_FRAGMENT, buffer: { type: 'storage' } },
        { binding: 3, visibility: STAGE_FRAGMENT, buffer: { type: 'storage' } },
        { binding: 4, visibility: STAGE_FRAGMENT, texture: { sampleType: 'depth' } },
      ],
    });

    const computePipelineLayout = device.createPipelineLayout({
      label: 'gpuShatter.computePipelineLayout',
      bindGroupLayouts: [computeLayout],
    });
    const computeModule = device.createShaderModule({
      label: 'gpuShatter.compute',
      code: `${pcgHashCode}\n${quaternionCode}\n${gpuShatterCommonCode}\n${computeCode}\n${SHATTER_WIND_STUB_WGSL}`,
    });
    const spawnPipeline = device.createComputePipeline({
      label: 'gpuShatter.spawnPipeline',
      layout: computePipelineLayout,
      compute: { module: computeModule, entryPoint: 'spawnShatterShards' },
    });
    const stepPipeline = device.createComputePipeline({
      label: 'gpuShatter.stepPipeline',
      layout: computePipelineLayout,
      compute: { module: computeModule, entryPoint: 'stepShatterShards' },
    });
    const visibilityPipelineLayout = device.createPipelineLayout({
      label: 'gpuShatter.visibilityPipelineLayout',
      bindGroupLayouts: [visibilityLayout],
    });
    const visibilityModule = device.createShaderModule({
      label: 'gpuShatter.visibility',
      code: `${highLowCode}\n${quaternionCode}\n${gpuShatterCommonCode}\n${fullyOccludedCode}\n${visibilityCode}`,
    });
    const visibilityPipeline = device.createComputePipeline({
      label: 'gpuShatter.visibilityPipeline',
      layout: visibilityPipelineLayout,
      compute: { module: visibilityModule, entryPoint: 'cullShatterShards' },
    });
    const renderVertModule = device.createShaderModule({
      label: 'gpuShatter.renderVert',
      code: `${highLowCode}\n${quaternionCode}\n${archLightingCode}\n${gpuShatterCommonCode}\n${renderCode}`,
    });
    const glassCollectModule = device.createShaderModule({
      label: 'gpuShatter.glassCollect',
      code: `${nativeGlassOitInsertCode}\n${glassCollectCode}`,
    });
    const streamlineModule = device.createShaderModule({
      label: 'gpuShatter.vortexStreamlines',
      code: `${highLowCode}\n${pcgHashCode}\n${nativeGlassOitInsertCode}\n${gpuShatterCommonCode}\n${streamlineCode}`,
    });

    const spawnQueue = alloc(
      'gpuShatter.spawnQueue',
      SPAWN_QUEUE_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    device.queue.writeBuffer(
      spawnQueue.resource.resource!,
      0,
      new Uint32Array([0, SPAWN_QUEUE_CAPACITY, 0, 0])
    );

    const poolHeader = alloc(
      'gpuShatter.poolHeader',
      POOL_HEADER_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
    );
    device.queue.writeBuffer(poolHeader.resource.resource!, 0, new Uint32Array(4));

    const shards = alloc(
      'gpuShatter.shards',
      GPU_SHATTER_MAX_SHARDS * SHARD_STRIDE_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    const visibleIds = alloc(
      'gpuShatter.visibleIds',
      GPU_SHATTER_MAX_SHARDS * 4,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    const indirectArgs = alloc(
      'gpuShatter.indirectArgs',
      INDIRECT_ARGS_BYTES,
      GPUBufferUsage.INDIRECT | GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    device.queue.writeBuffer(
      indirectArgs.resource.resource!,
      0,
      new Uint32Array([VERTS_PER_TEMPLATE, 0, 0, 0, STREAMLINE_VERTS_PER_RIBBON, 0, 0, 0])
    );

    const templateData = buildSharpGlassShardTemplates();
    const templateVerts = alloc(
      'gpuShatter.templateVerts',
      templateData.byteLength,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    device.queue.writeBuffer(
      templateVerts.resource.resource!,
      0,
      templateData.buffer,
      templateData.byteOffset,
      templateData.byteLength
    );

    const stepParams = alloc(
      'gpuShatter.stepParams',
      STEP_PARAMS_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const renderFrame = alloc(
      'gpuShatter.renderFrame',
      RENDER_FRAME_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    const visFrame = alloc(
      'gpuShatter.visFrame',
      VIS_FRAME_BYTES,
      GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    );
    // Precompute exact per-template local AABB bounds from SHARD_POLYGONS (includes Y > 0.50 up to 0.56 and Z in [-0.5, 0.5]).
    for (let t = 0; t < TEMPLATE_COUNT; t++) {
      const poly = SHARD_POLYGONS[t]!;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < poly.length; i++) {
        const pt = poly[i]!;
        if (pt[0] < minX) {
          minX = pt[0];
        }
        if (pt[0] > maxX) {
          maxX = pt[0];
        }
        if (pt[1] < minY) {
          minY = pt[1];
        }
        if (pt[1] > maxY) {
          maxY = pt[1];
        }
      }
      const minOff = 48 + t * 4;
      const maxOff = 48 + 40 + t * 4;
      this._visFrameF32[minOff] = minX;
      this._visFrameF32[minOff + 1] = minY;
      this._visFrameF32[minOff + 2] = -0.5;
      this._visFrameF32[minOff + 3] = 0;
      this._visFrameF32[maxOff] = maxX;
      this._visFrameF32[maxOff + 1] = maxY;
      this._visFrameF32[maxOff + 2] = 0.5;
      this._visFrameF32[maxOff + 3] = 0;
    }
    const materialTable = alloc(
      'gpuShatter.materialTable',
      GPU_DESTRUCTION_MATERIAL_TABLE_BYTES,
      GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    );
    const initialMatTable = this._pendingMaterialTable ?? new DestructionMaterialStore().packGpuTable();
    device.queue.writeBuffer(
      materialTable.resource.resource!,
      0,
      initialMatTable.buffer,
      initialMatTable.byteOffset,
      initialMatTable.byteLength
    );

    const emptyBindGroup = device.createBindGroup({ layout: emptyLayout, entries: [] });
    const renderBindGroup = device.createBindGroup({
      layout: renderLayout,
      entries: [
        { binding: 0, resource: { buffer: renderFrame.resource.resource! } },
        { binding: 1, resource: { buffer: templateVerts.resource.resource! } },
        { binding: 2, resource: { buffer: shards.resource.resource! } },
        { binding: 3, resource: { buffer: visibleIds.resource.resource! } },
      ],
    });

    const rb0 = alloc(
      'gpuShatter.readback0',
      POOL_HEADER_BYTES,
      GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    );
    const rb1 = alloc(
      'gpuShatter.readback1',
      POOL_HEADER_BYTES,
      GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST
    );

    return {
      device,
      computeLayout,
      visibilityLayout,
      renderLayout,
      streamlineLayout,
      emptyLayout,
      collectLayout,
      emptyBindGroup,
      spawnPipeline,
      stepPipeline,
      visibilityPipeline,
      windStepPipeline: undefined,
      windStepLayout: undefined,
      renderVertModule,
      glassCollectModule,
      streamlineModule,
      glassPipelines: new Map(),
      streamlinePipelines: new Map(),
      spawnQueue,
      poolHeader,
      shards,
      visibleIds,
      indirectArgs,
      templateVerts,
      stepParams,
      renderFrame,
      visFrame,
      materialTable,
      renderBindGroup,
      visBindGroups: new Map(),
      readbacks: [
        { backing: rb0, state: 'idle', generation: 0, deferredRelease: false },
        { backing: rb1, state: 'idle', generation: 0, deferredRelease: false },
      ],
      computeBindGroup: undefined,
      streamlineBindGroup: undefined,
      cachedUniformBuffer: undefined,
      cachedUniformSize: 0,
    };
  }

  private _getStreamlinePipeline(gpu: GpuShatterResources, colorFormat: GPUTextureFormat): GPURenderPipeline {
    let pipeline = gpu.streamlinePipelines.get(colorFormat);
    if (pipeline !== undefined) {
      return pipeline;
    }
    const pipelineLayout = gpu.device.createPipelineLayout({
      label: 'gpuShatter.streamlinePipelineLayout',
      bindGroupLayouts: [gpu.streamlineLayout, gpu.emptyLayout, gpu.emptyLayout, gpu.collectLayout],
    });
    pipeline = gpu.device.createRenderPipeline({
      label: `gpuShatter.streamline.${colorFormat}`,
      layout: pipelineLayout,
      vertex: {
        module: gpu.streamlineModule,
        entryPoint: 'vsVortexStreamline',
      },
      fragment: {
        module: gpu.streamlineModule,
        entryPoint: 'fsVortexStreamline',
        targets: [{ format: colorFormat, writeMask: 0 }],
      },
      primitive: { topology: 'triangle-strip', cullMode: 'none' },
    });
    gpu.streamlinePipelines.set(colorFormat, pipeline);
    return pipeline;
  }

  private _getWindStepPipeline(gpu: GpuShatterResources, windBgl: GPUBindGroupLayout): GPUComputePipeline {
    if (gpu.windStepPipeline !== undefined && gpu.windStepLayout === windBgl) {
      return gpu.windStepPipeline;
    }
    const windPipelineLayout = gpu.device.createPipelineLayout({
      label: 'gpuShatter.windComputePipelineLayout',
      bindGroupLayouts: [gpu.computeLayout, windBgl],
    });
    const windComputeModule = gpu.device.createShaderModule({
      label: 'gpuShatter.windCompute',
      code: `${pcgHashCode}\n${quaternionCode}\n${gpuShatterCommonCode}\n${sceneWindSampleCode}\n${computeCode}\n${SHATTER_WIND_HUB_ADAPTER_WGSL}`,
    });
    const pipeline = gpu.device.createComputePipeline({
      label: 'gpuShatter.windStepPipeline',
      layout: windPipelineLayout,
      compute: { module: windComputeModule, entryPoint: 'stepShatterShards' },
    });
    gpu.windStepPipeline = pipeline;
    gpu.windStepLayout = windBgl;
    return pipeline;
  }

  private _getGlassPipeline(gpu: GpuShatterResources, colorFormat: GPUTextureFormat): GPURenderPipeline {
    let pipeline = gpu.glassPipelines.get(colorFormat);
    if (pipeline !== undefined) {
      return pipeline;
    }
    const pipelineLayout = gpu.device.createPipelineLayout({
      label: 'gpuShatter.glassPipelineLayout',
      bindGroupLayouts: [gpu.renderLayout, gpu.emptyLayout, gpu.emptyLayout, gpu.collectLayout],
    });
    pipeline = gpu.device.createRenderPipeline({
      label: `gpuShatter.glass.${colorFormat}`,
      layout: pipelineLayout,
      vertex: {
        module: gpu.renderVertModule,
        entryPoint: 'vsGpuShatterGlass',
      },
      fragment: {
        module: gpu.glassCollectModule,
        entryPoint: 'collectNaniteCluster',
        targets: [{ format: colorFormat, writeMask: 0 }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    gpu.glassPipelines.set(colorFormat, pipeline);
    return pipeline;
  }
}
