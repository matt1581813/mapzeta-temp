import { Cartesian3, Ray, type Cartesian2 } from '@cesium/core';
import type { WebGPUBackend } from '../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../gpu/shaders/ShaderSource.js';
import type { FrameView, MainViewDepthConvention } from '../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../pipeline/contracts/SceneDepth.js';
import type { Camera } from './Camera.js';
import type { CameraDepthPicker } from './CameraController.js';
import downsampleCode from './shaders/sceneDepthDownsample.wgsl';

export const SCENE_DEPTH_GRID_WIDTH = 160;
export const SCENE_DEPTH_GRID_HEIGHT = 90;
const SCENE_DEPTH_GRID_COUNT = SCENE_DEPTH_GRID_WIDTH * SCENE_DEPTH_GRID_HEIGHT;
const SCENE_DEPTH_GRID_BYTES = SCENE_DEPTH_GRID_COUNT * 4;
const UNIFORM_BYTES = 16;
const MIN_CAPTURE_INTERVAL_MS = 80;
const STAGE_COMPUTE = 4;
const USAGE_UNIFORM_COPY_DST = 0x40 | 0x08;
const USAGE_STORAGE_COPY_SRC = 0x80 | 0x04;
const USAGE_COPY_DST_MAP_READ = 0x08 | 0x01;
const MAP_MODE_READ = 1;

export interface SceneDepthObserver {
  encode(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot, view: FrameView): void;
  settle(submitted: boolean): void;
  releaseGpu(): void;
  reset(): void;
}

interface SnapshotCameraState {
  readonly position: Cartesian3;
  readonly right: Cartesian3;
  readonly up: Cartesian3;
  readonly direction: Cartesian3;
  readonly inverseProjection: Float64Array;
  convention: MainViewDepthConvention;
  cssWidth: number;
  cssHeight: number;
  viewRevision: number;
  projectionRevision: number;
}

function createCameraState(): SnapshotCameraState {
  return {
    position: new Cartesian3(),
    right: new Cartesian3(),
    up: new Cartesian3(),
    direction: new Cartesian3(),
    inverseProjection: new Float64Array(16),
    convention: 'reverse-z-infinite-perspective',
    cssWidth: 1,
    cssHeight: 1,
    viewRevision: -1,
    projectionRevision: -1,
  };
}

function copyCameraState(dst: SnapshotCameraState, src: SnapshotCameraState): void {
  Cartesian3.clone(src.position, dst.position);
  Cartesian3.clone(src.right, dst.right);
  Cartesian3.clone(src.up, dst.up);
  Cartesian3.clone(src.direction, dst.direction);
  dst.inverseProjection.set(src.inverseProjection);
  dst.convention = src.convention;
  dst.cssWidth = src.cssWidth;
  dst.cssHeight = src.cssHeight;
  dst.viewRevision = src.viewRevision;
  dst.projectionRevision = src.projectionRevision;
}

/**
 * Non-blocking GPU depth cache implementing CameraDepthPicker.
 * Downsamples Reverse-Z scene depth into a 160x90 float32 grid (56 KiB) strictly on demand
 * (0 GPU work while idle; <= 12 Hz during motion) and unprojects hits in double-precision ECEF.
 */
export class SceneDepthPicker implements CameraDepthPicker, SceneDepthObserver {
  private _layout: BindGroupLayoutRecord | undefined;
  private _module: ShaderModuleHandle | undefined;
  private _pipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private _uniformBuffer: GPUBuffer | undefined;
  private _storageBuffer: GPUBuffer | undefined;
  private _readbackBuffer: GPUBuffer | undefined;
  private _bindGroup: GPUBindGroup | undefined;
  private _cachedDepth: SceneDepthSnapshot | undefined;
  private _uniformWidth = 0;
  private _uniformHeight = 0;
  private readonly _uniformWords = new Uint32Array(4);

  private _preparing = false;
  private _prepared = false;
  private _prepareEpoch = 0;
  private _state: 'idle' | 'encoded' | 'mapping' = 'idle';
  private _mapToken = 0;
  private _destroyed = false;

  private _lastEncodedViewRev = -1;
  private _lastEncodedProjRev = -1;
  private _lastEncodedSceneRev = -1;
  private _lastEncodedDepth: SceneDepthSnapshot | undefined;
  private _lastCaptureAt = -Infinity;

  private _hasSnapshot = false;
  private readonly _cpuDepths = new Float32Array(SCENE_DEPTH_GRID_COUNT);
  private readonly _pendingCamera = createCameraState();
  private readonly _activeCamera = createCameraState();
  private readonly _tmpRay = new Ray();
  private readonly _tmpDelta = new Cartesian3();

  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _camera: Camera,
    private readonly _getSceneRevision: () => number
  ) {}

  /** Synchronously pick the cached Reverse-Z world point under CSS window coordinates, or undefined on sky/miss. */
  pick(position: Readonly<Cartesian2>, result: Cartesian3): Cartesian3 | undefined {
    if (!this._hasSnapshot) {
      return undefined;
    }
    const snap = this._activeCamera;
    const width = snap.cssWidth;
    const height = snap.cssHeight;
    if (width <= 0 || height <= 0) {
      return undefined;
    }
    const u = position.x / width;
    const v = position.y / height;
    if (u < 0 || u > 1 || v < 0 || v > 1) {
      return undefined;
    }
    const gx = Math.min(SCENE_DEPTH_GRID_WIDTH - 1, Math.max(0, Math.floor(u * SCENE_DEPTH_GRID_WIDTH)));
    const gy = Math.min(SCENE_DEPTH_GRID_HEIGHT - 1, Math.max(0, Math.floor(v * SCENE_DEPTH_GRID_HEIGHT)));
    const depth = this._cpuDepths[gy * SCENE_DEPTH_GRID_WIDTH + gx]!;
    if (!Number.isFinite(depth) || depth <= 0) {
      return undefined;
    }
    const world = unprojectReverseZDepth(snap, position.x, position.y, depth, result);
    if (world === undefined) {
      return undefined;
    }
    // If camera moved slightly since the last async snapshot, project onto the live cursor ray.
    if (this._camera.frameView.viewRevision !== snap.viewRevision) {
      if (Cartesian3.dot(this._camera.directionWC, snap.direction) < 0.9) {
        return undefined;
      }
      const ray = this._camera.pickRayForInput(position, this._tmpRay);
      Cartesian3.subtract(world, ray.origin, this._tmpDelta);
      const along = Cartesian3.dot(this._tmpDelta, ray.direction);
      if (!Number.isFinite(along) || along <= 0) {
        return undefined;
      }
      return Ray.getPoint(ray, along, result);
    }
    return world;
  }

  /** Test hook: load a synthetic depth grid and camera state directly without GPU readback. */
  loadSnapshotForTest(
    depths: Float32Array,
    view: FrameView,
    camera: Camera
  ): void {
    if (depths.length !== SCENE_DEPTH_GRID_COUNT) {
      throw new RangeError(`Expected ${SCENE_DEPTH_GRID_COUNT} depth samples.`);
    }
    this._cpuDepths.set(depths);
    this._captureCameraState(this._activeCamera, view, camera);
    this._hasSnapshot = true;
  }

  encode(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot, view: FrameView): void {
    if (this._destroyed) {
      return;
    }
    if (!this._prepared) {
      if (!this._preparing) {
        void this._prepare();
      }
      return;
    }
    if (this._state !== 'idle') {
      return;
    }
    const sceneRev = this._getSceneRevision();
    const dirty =
      !this._hasSnapshot ||
      this._lastEncodedViewRev !== view.viewRevision ||
      this._lastEncodedProjRev !== view.projectionRevision ||
      this._lastEncodedSceneRev !== sceneRev ||
      this._lastEncodedDepth !== depth;
    if (!dirty) {
      return;
    }
    const now = performance.now();
    if (this._hasSnapshot && now - this._lastCaptureAt < MIN_CAPTURE_INTERVAL_MS) {
      return;
    }

    if (depth.width !== this._uniformWidth || depth.height !== this._uniformHeight) {
      this._uniformWidth = depth.width;
      this._uniformHeight = depth.height;
      this._uniformWords[0] = depth.width >>> 0;
      this._uniformWords[1] = depth.height >>> 0;
      this._uniformWords[2] = SCENE_DEPTH_GRID_WIDTH;
      this._uniformWords[3] = SCENE_DEPTH_GRID_HEIGHT;
      this._backend.device.queue.writeBuffer(this._uniformBuffer!, 0, this._uniformWords);
    }

    if (this._cachedDepth !== depth || this._bindGroup === undefined) {
      this._bindGroup = this._backend.device.createBindGroup({
        label: 'scene depth downsample',
        layout: this._layout!.layout,
        entries: [
          { binding: 0, resource: { buffer: this._uniformBuffer!, offset: 0, size: UNIFORM_BYTES } },
          { binding: 1, resource: depth.view },
          { binding: 2, resource: { buffer: this._storageBuffer! } },
        ],
      });
      this._cachedDepth = depth;
    }

    this._captureCameraState(this._pendingCamera, view, this._camera);
    const pass = encoder.beginComputePass({ label: 'scene.depthPickerDownsample' });
    pass.setPipeline(this._pipeline!.pipeline!);
    pass.setBindGroup(0, this._bindGroup);
    pass.dispatchWorkgroups(Math.ceil(SCENE_DEPTH_GRID_WIDTH / 8), Math.ceil(SCENE_DEPTH_GRID_HEIGHT / 8), 1);
    pass.end();
    encoder.copyBufferToBuffer(this._storageBuffer!, 0, this._readbackBuffer!, 0, SCENE_DEPTH_GRID_BYTES);

    this._state = 'encoded';
    this._lastEncodedViewRev = view.viewRevision;
    this._lastEncodedProjRev = view.projectionRevision;
    this._lastEncodedSceneRev = sceneRev;
    this._lastEncodedDepth = depth;
    this._lastCaptureAt = now;
  }

  settle(submitted: boolean): void {
    if (this._state !== 'encoded') {
      return;
    }
    if (!submitted || this._destroyed || this._readbackBuffer === undefined) {
      this._state = 'idle';
      return;
    }
    this._state = 'mapping';
    const token = ++this._mapToken;
    const buffer = this._readbackBuffer;
    void buffer.mapAsync(MAP_MODE_READ).then(
      () => {
        if (this._destroyed || token !== this._mapToken || this._readbackBuffer !== buffer) {
          return;
        }
        try {
          const mapped = new Float32Array(buffer.getMappedRange());
          this._cpuDepths.set(mapped);
          copyCameraState(this._activeCamera, this._pendingCamera);
          this._hasSnapshot = true;
        } finally {
          buffer.unmap();
          this._state = 'idle';
        }
      },
      () => {
        if (token === this._mapToken) {
          this._state = 'idle';
        }
      }
    );
  }

  /** Release owned GPU resources when scene has no active depth attachment (keeps empty-scene resource count 0). */
  releaseGpu(): void {
    this._prepareEpoch++;
    this._preparing = false;
    this._prepared = false;
    this._mapToken++;
    this._state = 'idle';
    this._bindGroup = undefined;
    this._cachedDepth = undefined;
    this._lastEncodedDepth = undefined;
    this._uniformWidth = 0;
    this._uniformHeight = 0;
    this._hasSnapshot = false;
    if (this._uniformBuffer !== undefined) {
      this._backend.releaseBufferResource(this._uniformBuffer);
      this._uniformBuffer = undefined;
    }
    if (this._storageBuffer !== undefined) {
      this._backend.releaseBufferResource(this._storageBuffer);
      this._storageBuffer = undefined;
    }
    if (this._readbackBuffer !== undefined) {
      this._backend.releaseBufferResource(this._readbackBuffer);
      this._readbackBuffer = undefined;
    }
    if (this._pipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    if (this._module !== undefined) {
      this._backend.shaderCompiler.release(this._module);
      this._module = undefined;
    }
    this._layout = undefined;
  }

  reset(): void {
    this.releaseGpu();
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.releaseGpu();
  }

  private _captureCameraState(dst: SnapshotCameraState, view: FrameView, camera: Camera): void {
    Cartesian3.clone(view.positionWC, dst.position);
    Cartesian3.clone(camera.rightWC, dst.right);
    Cartesian3.clone(camera.upWC, dst.up);
    Cartesian3.clone(camera.directionWC, dst.direction);
    const inv = view.inverseProjection;
    for (let i = 0; i < 16; i++) {
      dst.inverseProjection[i] = inv[i]!;
    }
    dst.convention = view.depthConvention;
    dst.cssWidth = camera.cssWidth;
    dst.cssHeight = camera.cssHeight;
    dst.viewRevision = view.viewRevision;
    dst.projectionRevision = view.projectionRevision;
  }

  private async _prepare(): Promise<void> {
    if (this._preparing || this._prepared || this._destroyed) {
      return;
    }
    this._preparing = true;
    const epoch = ++this._prepareEpoch;
    const b = this._backend;
    let mod: ShaderModuleHandle | undefined;
    let pipe: PipelineHandle<GPUComputePipeline> | undefined;
    try {
      const empty = await b.bindGroupLayouts.getOrCreate({ entries: [] });
      const layout = await b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: STAGE_COMPUTE, buffer: { type: 'uniform', minBindingSize: UNIFORM_BYTES } },
          { binding: 1, visibility: STAGE_COMPUTE, texture: { sampleType: 'depth' } },
          { binding: 2, visibility: STAGE_COMPUTE, buffer: { type: 'storage' } },
        ],
      });
      const pl = await b.pipelineLayouts.getOrCreate([layout, empty, empty, empty]);
      mod = await b.shaderCompiler.acquireModule({
        source: await createShaderSource({
          id: 'sceneDepthPicker.downsample',
          stage: 'compute',
          entryPoints: ['downsampleDepth'],
          code: downsampleCode,
        }),
      });
      pipe = await b.pipelineCompiler.acquireCompute({
        layout: pl,
        compute: { module: mod, entryPoint: 'downsampleDepth' },
      });
      if (this._destroyed || epoch !== this._prepareEpoch) {
        b.pipelineCompiler.release(pipe);
        b.shaderCompiler.release(mod);
        return;
      }
      this._layout = layout;
      this._module = mod;
      this._pipeline = pipe;
      this._uniformBuffer = b.createBufferResource({
        label: 'scene depth picker uniform',
        size: UNIFORM_BYTES,
        usage: USAGE_UNIFORM_COPY_DST,
      });
      this._storageBuffer = b.createBufferResource({
        label: 'scene depth picker storage',
        size: SCENE_DEPTH_GRID_BYTES,
        usage: USAGE_STORAGE_COPY_SRC,
      });
      this._readbackBuffer = b.createBufferResource({
        label: 'scene depth picker readback',
        size: SCENE_DEPTH_GRID_BYTES,
        usage: USAGE_COPY_DST_MAP_READ,
      });
      this._prepared = true;
    } catch (error) {
      if (pipe !== undefined) {
        b.pipelineCompiler.release(pipe);
      }
      if (mod !== undefined) {
        b.shaderCompiler.release(mod);
      }
      if (!this._destroyed && epoch === this._prepareEpoch) {
        console.error('SceneDepthPicker preparation failed:', error);
      }
    } finally {
      if (epoch === this._prepareEpoch) {
        this._preparing = false;
      }
    }
  }
}

/**
 * Unproject a Reverse-Z depth sample at CSS window coordinates back into double-precision ECEF.
 */
export function unprojectReverseZDepth(
  snap: SnapshotCameraState,
  cssX: number,
  cssY: number,
  depth: number,
  result: Cartesian3
): Cartesian3 | undefined {
  if (!Number.isFinite(depth) || depth <= 0 || depth > 1) {
    return undefined;
  }
  const ndcX = (2 / snap.cssWidth) * cssX - 1;
  const ndcY = (2 / snap.cssHeight) * (snap.cssHeight - cssY) - 1;
  const inv = snap.inverseProjection;
  let ex: number;
  let ey: number;
  let ez: number;
  if (snap.convention === 'reverse-z-infinite-perspective') {
    const cw = inv[11]! * depth;
    if (!Number.isFinite(cw) || cw <= 1e-12) {
      return undefined;
    }
    ex = (inv[0]! * ndcX + inv[12]!) / cw;
    ey = (inv[5]! * ndcY + inv[13]!) / cw;
    ez = -1 / cw;
  } else {
    ex = inv[0]! * ndcX + inv[12]!;
    ey = inv[5]! * ndcY + inv[13]!;
    ez = inv[10]! * depth + inv[14]!;
  }
  const forward = -ez;
  if (!Number.isFinite(ex) || !Number.isFinite(ey) || !Number.isFinite(forward) || forward <= 0) {
    return undefined;
  }
  result.x = snap.position.x + ex * snap.right.x + ey * snap.up.x + forward * snap.direction.x;
  result.y = snap.position.y + ex * snap.right.y + ey * snap.up.y + forward * snap.direction.y;
  result.z = snap.position.z + ex * snap.right.z + ey * snap.up.z + forward * snap.direction.z;
  return result;
}
