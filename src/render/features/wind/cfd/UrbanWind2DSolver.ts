/**
 * MapZeta M3-A `urban-2d` GPU MAC + 6-Level 2D Geometric Multigrid Wind Solver (`256x256x1`).
 *
 * Hard architecture invariants:
 * - WebGPU 1.0 Core compliant: explicit GPUBindGroupLayouts, <= 6 storage buffers per stage, separate Red/Black dispatches.
 * - Pre-baked per-level Multigrid parameter UBOs (zero intra-frame `writeBuffer` clobbering, zero steady-state allocations).
 * - Encodes building height `H` (metres AGL) in RGBA16F `.b` channel alongside `uEast*fw, uNorth*fw, fw`,
 *   allowing `sceneWindSample.wgsl` to distinguish 15m podium roofs from 528m skyscrapers via point `textureLoad`.
 * - Deterministic pseudo-time step convergence budget -> automatic 0-dispatch steady-state sleep (no GPU `mapAsync` stalls).
 * - Strict 3-slot homogeneous publication & `FrameTransaction` `settle(submitted)` rollback semantics.
 */

import type {
  NormalizedWindFieldConfiguration,
  NormalizedWindObstacleBox,
  Vec3Tuple,
} from '../../../../shared/wind/WindFieldProtocol.js';
import type { WindTangentBasis } from '../../../../shared/wind/WindMath.js';
import type { SceneWindGpuBackend, SceneWindSolver, SceneWindVolumeEndpoints } from '../SceneWindHub.js';
import urban2DCoreWgsl from './shaders/urban2DCore.wgsl';
import urban2DSmoothWgsl from './shaders/urban2DSmooth.wgsl';
import urban2DTransferWgsl from './shaders/urban2DTransfer.wgsl';
import urban2DPublishWgsl from './shaders/urban2DPublish.wgsl';

export const URBAN_2D_GRID_N = 256;
export const URBAN_2D_MG_LEVELS: readonly number[] = Object.freeze([256, 128, 64, 32, 16, 8]);
export const URBAN_2D_DEFAULT_EXTENT_M = 1024;
export const URBAN_2D_DEFAULT_BUDGET_STEPS = 20;
const PARAMS_UBO_BYTES = 64;
const DEFAULT_MAX_SPEED_MPS = 120;

export interface UrbanWind2DSolverOptions {
  /** Horizontal square domain extent in metres (default 1024 m -> 4 m cells). */
  readonly extentM?: number | undefined;
  /** Deterministic pseudo-time steps to run after a dirty wake before freezing to 0-dispatch sleep. */
  readonly convergenceBudgetSteps?: number | undefined;
  /** Fixed physical pseudo-time step in seconds (default 0.08 s). */
  readonly fixedDtSeconds?: number | undefined;
  /** Multigrid V-cycles per pseudo-time step (default 2). */
  readonly vCyclesPerStep?: number | undefined;
  /** Red-Black SOR omega weight (default 1.35). */
  readonly sorOmega?: number | undefined;
}

export interface RasterizedObstacles2D {
  readonly n: number;
  readonly heightField: Float32Array;
  readonly solidPyramid: readonly Uint32Array[];
  readonly solidCellCount: number;
}

/**
 * Rasterize rotated architectural OBB obstacles onto a 2D `N x N` grid, producing:
 * - `heightField`: maximum building roof height AGL (metres) per cell center.
 * - `solidPyramid`: 6-level Multigrid solid masks (coarse cells become solid only if all 4 fine children are solid,
 *   preventing narrow street canyons from being artificially sealed off).
 */
export function rasterizeObstacles2D(
  obstacles: readonly NormalizedWindObstacleBox[],
  n: number,
  minX: number,
  minY: number,
  cellSizeM: number,
  groundOffsetM: number,
  referenceHeightM = 2.0
): RasterizedObstacles2D {
  const count = n * n;
  const heightField = new Float32Array(count);
  const solid0 = new Uint32Array(count);
  let solidCellCount = 0;

  if (obstacles.length > 0) {
    // Precompute trig + bounding circles per obstacle once outside cell loops.
    const prepared = obstacles.map((box) => {
      const cosY = Math.cos(-box.yawRad);
      const sinY = Math.sin(-box.yawRad);
      const radius = Math.hypot(box.halfExtentsM[0], box.halfExtentsM[1]);
      const baseAgl = box.centerEnuM[2] - box.halfExtentsM[2] - groundOffsetM;
      const topAgl = box.centerEnuM[2] + box.halfExtentsM[2] - groundOffsetM;
      return {
        cx: box.centerEnuM[0],
        cy: box.centerEnuM[1],
        hx: box.halfExtentsM[0],
        hy: box.halfExtentsM[1],
        cosY,
        sinY,
        radius,
        baseAgl,
        topAgl,
      };
    });

    for (let iy = 0; iy < n; iy++) {
      const py = minY + (iy + 0.5) * cellSizeM;
      const row = iy * n;
      for (let ix = 0; ix < n; ix++) {
        const px = minX + (ix + 0.5) * cellSizeM;
        let maxTop = 0;
        let blocksRefPlane = false;
        for (let k = 0; k < prepared.length; k++) {
          const ob = prepared[k]!;
          const dx = px - ob.cx;
          const dy = py - ob.cy;
          if (Math.abs(dx) > ob.radius || Math.abs(dy) > ob.radius) {
            continue;
          }
          const lx = dx * ob.cosY - dy * ob.sinY;
          const ly = dx * ob.sinY + dy * ob.cosY;
          if (Math.abs(lx) <= ob.hx && Math.abs(ly) <= ob.hy) {
            if (ob.topAgl > maxTop) {
              maxTop = ob.topAgl;
            }
            if (ob.baseAgl <= referenceHeightM && ob.topAgl >= referenceHeightM) {
              blocksRefPlane = true;
            }
          }
        }
        const cid = row + ix;
        heightField[cid] = maxTop;
        if (blocksRefPlane) {
          solid0[cid] = 1;
          solidCellCount += 1;
        }
      }
    }
  }

  const solidPyramid: Uint32Array[] = [solid0];
  let fine = solid0;
  let fineN = n;
  for (let lvl = 1; lvl < URBAN_2D_MG_LEVELS.length; lvl++) {
    const coarseN = fineN >> 1;
    const coarse = new Uint32Array(coarseN * coarseN);
    for (let cy = 0; cy < coarseN; cy++) {
      for (let cx = 0; cx < coarseN; cx++) {
        const fx = cx * 2;
        const fy = cy * 2;
        const s00 = fine[fy * fineN + fx]!;
        const s10 = fine[fy * fineN + fx + 1]!;
        const s01 = fine[(fy + 1) * fineN + fx]!;
        const s11 = fine[(fy + 1) * fineN + fx + 1]!;
        coarse[cy * coarseN + cx] = s00 !== 0 && s10 !== 0 && s01 !== 0 && s11 !== 0 ? 1 : 0;
      }
    }
    solidPyramid.push(coarse);
    fine = coarse;
    fineN = coarseN;
  }

  return { n, heightField, solidPyramid, solidCellCount };
}

function computeObstacleFingerprint(
  obstacles: readonly NormalizedWindObstacleBox[],
  groundOffsetM: number,
  referenceHeightM: number
): string {
  if (obstacles.length === 0) {
    return `empty:${groundOffsetM.toFixed(2)}:${referenceHeightM.toFixed(2)}`;
  }
  let acc = `${obstacles.length}:${groundOffsetM.toFixed(2)}:${referenceHeightM.toFixed(2)}`;
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i]!;
    acc += `|${o.centerEnuM[0].toFixed(2)},${o.centerEnuM[1].toFixed(2)},${o.centerEnuM[2].toFixed(2)},${o.halfExtentsM[0].toFixed(2)},${o.halfExtentsM[1].toFixed(2)},${o.halfExtentsM[2].toFixed(2)},${o.yawRad.toFixed(3)}`;
  }
  return acc;
}

interface MgLevelGpu {
  readonly n: number;
  readonly phi: GPUBuffer;
  readonly rhs: GPUBuffer;
  readonly solid: GPUBuffer;
  readonly redUbo: GPUBuffer;
  readonly blackUbo: GPUBuffer;
  readonly smoothRedBg: GPUBindGroup;
  readonly smoothBlackBg: GPUBindGroup;
  readonly transferUbo?: GPUBuffer | undefined;
  readonly transferBg?: GPUBindGroup | undefined;
}

/**
 * Scene-Worker GPU 2D MAC + 6-Level Multigrid solver for everyday urban street canyon & vegetation wind.
 */
export class UrbanWind2DSolver implements SceneWindSolver {
  readonly mode = 'urban-2d' as const;

  private readonly _backend: SceneWindGpuBackend;
  private readonly _n = URBAN_2D_GRID_N;
  private readonly _extentM: number;
  private readonly _cellSizeM: number;
  private readonly _budgetSteps: number;
  private readonly _fixedDtSeconds: number;
  private readonly _vCyclesPerStep: number;
  private readonly _sorOmega: number;

  private _destroyed = false;
  private _ready = false;
  private _preparing: Promise<void> | undefined;

  // GPU pipelines
  private _advectUPipeline: GPUComputePipeline | undefined;
  private _advectVPipeline: GPUComputePipeline | undefined;
  private _divPipeline: GPUComputePipeline | undefined;
  private _projectUPipeline: GPUComputePipeline | undefined;
  private _projectVPipeline: GPUComputePipeline | undefined;
  private _smoothPipeline: GPUComputePipeline | undefined;
  private _restrictPipeline: GPUComputePipeline | undefined;
  private _prolongPipeline: GPUComputePipeline | undefined;
  private _publishPipeline: GPUComputePipeline | undefined;

  // Velocity ping-pong + obstacles + 6-level Multigrid
  private _coreParamsUbo: GPUBuffer | undefined;
  private _uBufs: [GPUBuffer, GPUBuffer] | undefined;
  private _vBufs: [GPUBuffer, GPUBuffer] | undefined;
  private _heightBuf: GPUBuffer | undefined;
  private _mgLevels: MgLevelGpu[] = [];
  private _coreBgs: [GPUBindGroup, GPUBindGroup] | undefined;

  // 3-slot homogeneous RGBA16F 256x256x1 publication textures
  private _pubTextures: [GPUTexture, GPUTexture, GPUTexture] | undefined;
  private _pubViews: [GPUTextureView, GPUTextureView, GPUTextureView] | undefined;
  private _publishBgs:
    [[GPUBindGroup, GPUBindGroup, GPUBindGroup], [GPUBindGroup, GPUBindGroup, GPUBindGroup]] | undefined;

  // Transactional solver state
  private _ping = 0;
  private _slotV0 = 0;
  private _slotV1 = 0;
  private _slotCand = 1;
  private _hasPublishedOnce = false;
  private _topologyGeneration = 1;
  private _simTimeSeconds = 0;
  private _t0Seconds = 0;
  private _t1Seconds = 0;
  private _remainingBudgetSteps = 0;
  private _sleeping = true;
  private _lastFrameDispatches = 0;
  private _lastWindEast = Number.NaN;
  private _lastWindNorth = Number.NaN;
  private _lastObstacleFingerprint = '';
  private _lastGroundOffsetM = 0;

  // Pending transaction snapshot (reused in place; zero per-frame allocation)
  private _pendingActive = false;
  private _pendingNextPing = 0;
  private _pendingNextSlotV0 = 0;
  private _pendingNextSlotV1 = 0;
  private _pendingNextSlotCand = 1;
  private _pendingNextHasPublished = false;
  private _pendingNextSimTime = 0;
  private _pendingNextT0 = 0;
  private _pendingNextT1 = 0;
  private _pendingNextRemaining = 0;
  private _pendingNextSleeping = true;
  private _pendingNextWindEast = 0;
  private _pendingNextWindNorth = 0;
  private _pendingTopologyReset = false;

  // Reusable uniform staging workspace
  private readonly _coreRaw = new ArrayBuffer(PARAMS_UBO_BYTES);
  private readonly _coreU32 = new Uint32Array(this._coreRaw);
  private readonly _coreF32 = new Float32Array(this._coreRaw);
  private _publication: SceneWindVolumeEndpoints | undefined;

  constructor(backend: SceneWindGpuBackend, options: UrbanWind2DSolverOptions = {}) {
    this._backend = backend;
    this._extentM = options.extentM ?? URBAN_2D_DEFAULT_EXTENT_M;
    this._cellSizeM = this._extentM / this._n;
    this._budgetSteps = Math.max(
      1,
      Math.floor(options.convergenceBudgetSteps ?? URBAN_2D_DEFAULT_BUDGET_STEPS)
    );
    this._fixedDtSeconds = options.fixedDtSeconds ?? 0.08;
    this._vCyclesPerStep = Math.max(1, Math.floor(options.vCyclesPerStep ?? 2));
    this._sorOmega = options.sorOmega ?? 1.35;
  }

  get ready(): boolean {
    return this._ready;
  }

  get sleeping(): boolean {
    return this._sleeping;
  }

  get remainingBudgetSteps(): number {
    return this._remainingBudgetSteps;
  }

  get lastFrameDispatches(): number {
    return this._lastFrameDispatches;
  }

  get publication(): SceneWindVolumeEndpoints | undefined {
    return this._publication;
  }

  /** Asynchronously compile all 4 WGSL modules (single `getCompilationInfo` per module) and allocate persistent GPU state. */
  prepare(): Promise<void> {
    if (this._ready) {
      return Promise.resolve();
    }
    if (this._preparing !== undefined) {
      return this._preparing;
    }
    this._preparing = this._initializeGpu().catch((error: unknown) => {
      this._preparing = undefined;
      throw error;
    });
    return this._preparing;
  }

  /**
   * Encode at most one 2D MAC + Multigrid pseudo-time step if dirty/awake; 0 dispatches once converged & sleeping.
   */
  beginFrame(
    encoder: GPUCommandEncoder | undefined,
    requestedTimeSeconds: number,
    config: NormalizedWindFieldConfiguration,
    basis: WindTangentBasis,
    parentWindEcef: Vec3Tuple
  ): void {
    this._lastFrameDispatches = 0;
    this._pendingActive = false;
    if (this._destroyed) {
      return;
    }
    if (!this._ready) {
      void this.prepare();
      return;
    }
    if (encoder === undefined) {
      return;
    }

    const windEast =
      parentWindEcef[0] * basis.east[0] +
      parentWindEcef[1] * basis.east[1] +
      parentWindEcef[2] * basis.east[2];
    const windNorth =
      parentWindEcef[0] * basis.north[0] +
      parentWindEcef[1] * basis.north[1] +
      parentWindEcef[2] * basis.north[2];

    const refHeightM = Math.max(1.0, config.customWind.referenceHeightM);
    const obstacleFp = computeObstacleFingerprint(config.obstacles, config.groundOffsetM, refHeightM);
    const obstaclesChanged = obstacleFp !== this._lastObstacleFingerprint;
    const windChanged =
      !Number.isFinite(this._lastWindEast) ||
      Math.hypot(windEast - this._lastWindEast, windNorth - this._lastWindNorth) > 0.25;

    let topologyReset = false;
    if (obstaclesChanged) {
      const half = 0.5 * this._extentM;
      const rast = rasterizeObstacles2D(
        config.obstacles,
        this._n,
        -half,
        -half,
        this._cellSizeM,
        config.groundOffsetM,
        refHeightM
      );
      this._uploadObstacles(rast);
      this._lastObstacleFingerprint = obstacleFp;
      this._lastGroundOffsetM = config.groundOffsetM;
      topologyReset = true;
    }

    let remaining = this._remainingBudgetSteps;
    if (!this._hasPublishedOnce || obstaclesChanged || windChanged) {
      remaining = this._budgetSteps;
    }

    if (remaining <= 0) {
      this._sleeping = true;
      return;
    }

    // Write dynamic core uniform once for this step (Multigrid level UBOs are pre-baked constants).
    // Set warmStartInit bit (bit 1) on first step or significant wind/obstacle reset so the domain seeds at ambient wind immediately.
    const warmStart = !this._hasPublishedOnce || obstaclesChanged || windChanged;
    this._coreU32[0] = this._n;
    this._coreU32[1] = this._n;
    this._coreU32[2] = this._n >> 1;
    this._coreU32[3] = warmStart ? 2 : 0;
    this._coreF32[4] = this._cellSizeM;
    this._coreF32[5] = this._fixedDtSeconds;
    this._coreF32[6] = this._sorOmega;
    this._coreF32[7] = 1.0;
    this._coreF32[8] = windEast;
    this._coreF32[9] = windNorth;
    this._coreF32[10] = 6.0;
    this._coreF32[11] = 6.0;
    this._coreF32[12] = 0.0;
    this._coreF32[13] = DEFAULT_MAX_SPEED_MPS;
    this._coreF32[14] = 0.0;
    this._coreF32[15] = 0.0;
    this._backend.device.queue.writeBuffer(this._coreParamsUbo!, 0, this._coreRaw);

    const coreBg = this._coreBgs![this._ping]!;
    const outPing = 1 - this._ping;
    const wgFull = Math.ceil(this._n / 8);
    const wgPlus1 = Math.ceil((this._n + 1) / 8);
    let dispatches = 0;

    const pass = encoder.beginComputePass({ label: 'UrbanWind2D.step' });

    // 1. Advect U & V faces
    pass.setPipeline(this._advectUPipeline!);
    pass.setBindGroup(0, coreBg);
    pass.dispatchWorkgroups(wgPlus1, wgFull, 1);
    dispatches += 1;

    pass.setPipeline(this._advectVPipeline!);
    pass.setBindGroup(0, coreBg);
    pass.dispatchWorkgroups(wgFull, wgPlus1, 1);
    dispatches += 1;

    // 2. Compute divergence & zero finest phi
    pass.setPipeline(this._divPipeline!);
    pass.setBindGroup(0, coreBg);
    pass.dispatchWorkgroups(wgFull, wgFull, 1);
    dispatches += 1;

    // 3. 6-level 2D Geometric Multigrid V-cycles (separate Red/Black dispatches)
    for (let vc = 0; vc < this._vCyclesPerStep; vc++) {
      // Downward sweep
      for (let lvl = 0; lvl < this._mgLevels.length - 1; lvl++) {
        const level = this._mgLevels[lvl]!;
        const wg = Math.ceil(level.n / 8);
        pass.setPipeline(this._smoothPipeline!);
        for (let s = 0; s < 2; s++) {
          pass.setBindGroup(0, level.smoothRedBg);
          pass.dispatchWorkgroups(wg, wg, 1);
          pass.setBindGroup(0, level.smoothBlackBg);
          pass.dispatchWorkgroups(wg, wg, 1);
          dispatches += 2;
        }
        const coarseWg = Math.ceil((level.n >> 1) / 8);
        pass.setPipeline(this._restrictPipeline!);
        pass.setBindGroup(0, level.transferBg!);
        pass.dispatchWorkgroups(coarseWg, coarseWg, 1);
        dispatches += 1;
      }

      // Coarsest solve (8x8)
      const coarsest = this._mgLevels[this._mgLevels.length - 1]!;
      const cWg = Math.ceil(coarsest.n / 8);
      pass.setPipeline(this._smoothPipeline!);
      for (let s = 0; s < 8; s++) {
        pass.setBindGroup(0, coarsest.smoothRedBg);
        pass.dispatchWorkgroups(cWg, cWg, 1);
        pass.setBindGroup(0, coarsest.smoothBlackBg);
        pass.dispatchWorkgroups(cWg, cWg, 1);
        dispatches += 2;
      }

      // Upward sweep
      for (let lvl = this._mgLevels.length - 2; lvl >= 0; lvl--) {
        const level = this._mgLevels[lvl]!;
        const wg = Math.ceil(level.n / 8);
        pass.setPipeline(this._prolongPipeline!);
        pass.setBindGroup(0, level.transferBg!);
        pass.dispatchWorkgroups(wg, wg, 1);
        dispatches += 1;

        pass.setPipeline(this._smoothPipeline!);
        for (let s = 0; s < 2; s++) {
          pass.setBindGroup(0, level.smoothRedBg);
          pass.dispatchWorkgroups(wg, wg, 1);
          pass.setBindGroup(0, level.smoothBlackBg);
          pass.dispatchWorkgroups(wg, wg, 1);
          dispatches += 2;
        }
      }
    }

    // 4. Velocity pressure projection
    pass.setPipeline(this._projectUPipeline!);
    pass.setBindGroup(0, coreBg);
    pass.dispatchWorkgroups(wgPlus1, wgFull, 1);
    dispatches += 1;

    pass.setPipeline(this._projectVPipeline!);
    pass.setBindGroup(0, coreBg);
    pass.dispatchWorkgroups(wgFull, wgPlus1, 1);
    dispatches += 1;

    // 5. Publish Candidate RGBA16F 256x256x1 (R=u*fw, G=v*fw, B=heightM, A=fw)
    pass.setPipeline(this._publishPipeline!);
    pass.setBindGroup(0, this._publishBgs![outPing]![this._slotCand]!);
    pass.dispatchWorkgroups(wgFull, wgFull, 1);
    dispatches += 1;

    pass.end();
    this._lastFrameDispatches = dispatches;

    // Stage transactional commit state (applied ONLY if `settle(true)`).
    const nextRemaining = Math.max(0, remaining - 1);
    const nextSimTime = this._hasPublishedOnce
      ? this._simTimeSeconds + this._fixedDtSeconds
      : requestedTimeSeconds;
    const isInitialOrReset = !this._hasPublishedOnce || topologyReset;

    this._pendingActive = true;
    this._pendingNextPing = outPing;
    this._pendingTopologyReset = topologyReset;
    this._pendingNextRemaining = nextRemaining;
    this._pendingNextSleeping = nextRemaining === 0;
    this._pendingNextWindEast = windEast;
    this._pendingNextWindNorth = windNorth;
    this._pendingNextHasPublished = true;
    this._pendingNextSimTime = nextSimTime;

    if (isInitialOrReset) {
      // Homogeneous snapshot invariant: initial or topology-reset publish binds V0 = V1 = Candidate.
      this._pendingNextSlotV0 = this._slotCand;
      this._pendingNextSlotV1 = this._slotCand;
      this._pendingNextSlotCand = (this._slotCand + 1) % 3;
      this._pendingNextT0 = nextSimTime;
      this._pendingNextT1 = nextSimTime;
    } else {
      const nextV0 = this._slotV1;
      const nextV1 = this._slotCand;
      const nextCand = [0, 1, 2].find((s) => s !== nextV0 && s !== nextV1) ?? 0;
      this._pendingNextSlotV0 = nextV0;
      this._pendingNextSlotV1 = nextV1;
      this._pendingNextSlotCand = nextCand;
      this._pendingNextT0 = this._t1Seconds;
      this._pendingNextT1 = nextSimTime;
    }
  }

  /** Commit or discard the pending 2D CFD step based on real `queue.submit()` acceptance. */
  settle(submitted: boolean): void {
    if (!this._pendingActive) {
      return;
    }
    this._pendingActive = false;
    if (!submitted || this._destroyed) {
      return;
    }

    this._ping = this._pendingNextPing;
    this._slotV0 = this._pendingNextSlotV0;
    this._slotV1 = this._pendingNextSlotV1;
    this._slotCand = this._pendingNextSlotCand;
    this._hasPublishedOnce = this._pendingNextHasPublished;
    this._simTimeSeconds = this._pendingNextSimTime;
    this._t0Seconds = this._pendingNextT0;
    this._t1Seconds = this._pendingNextT1;
    this._remainingBudgetSteps = this._pendingNextRemaining;
    this._sleeping = this._pendingNextSleeping;
    this._lastWindEast = this._pendingNextWindEast;
    this._lastWindNorth = this._pendingNextWindNorth;
    if (this._pendingTopologyReset) {
      this._topologyGeneration += 1;
    }

    const half = 0.5 * this._extentM;
    this._publication = Object.freeze({
      mode: 'urban-2d',
      view0: this._pubViews![this._slotV0]!,
      view1: this._pubViews![this._slotV1]!,
      cellSizeM: this._cellSizeM,
      outerMinEnuM: Object.freeze([-half, -half, this._lastGroundOffsetM] as const),
      outerExtentM: Object.freeze([this._extentM, this._extentM, 64] as const),
      atlasSplitNz0: 1,
      atlasTotalNz: 1,
      featherHorizM: 32,
      featherTopM: 0,
      modeBlend: 1.0,
      t0Seconds: this._t0Seconds,
      t1Seconds: this._t1Seconds,
      topologyGeneration: this._topologyGeneration,
      sleeping: this._sleeping,
      sourceKind: 'gpu-cfd',
    });
  }

  /** Release every GPU buffer and texture cleanly (zero resource leak). */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._ready = false;
    this._pendingActive = false;
    this._publication = undefined;

    if (this._coreParamsUbo !== undefined) {
      this._backend.releaseBufferResource(this._coreParamsUbo);
      this._coreParamsUbo = undefined;
    }
    if (this._uBufs !== undefined) {
      this._backend.releaseBufferResource(this._uBufs[0]);
      this._backend.releaseBufferResource(this._uBufs[1]);
      this._uBufs = undefined;
    }
    if (this._vBufs !== undefined) {
      this._backend.releaseBufferResource(this._vBufs[0]);
      this._backend.releaseBufferResource(this._vBufs[1]);
      this._vBufs = undefined;
    }
    if (this._heightBuf !== undefined) {
      this._backend.releaseBufferResource(this._heightBuf);
      this._heightBuf = undefined;
    }
    for (const lvl of this._mgLevels) {
      this._backend.releaseBufferResource(lvl.phi);
      this._backend.releaseBufferResource(lvl.rhs);
      this._backend.releaseBufferResource(lvl.solid);
      this._backend.releaseBufferResource(lvl.redUbo);
      this._backend.releaseBufferResource(lvl.blackUbo);
      if (lvl.transferUbo !== undefined) {
        this._backend.releaseBufferResource(lvl.transferUbo);
      }
    }
    this._mgLevels = [];
    if (this._pubTextures !== undefined) {
      this._backend.releaseTextureResource(this._pubTextures[0]);
      this._backend.releaseTextureResource(this._pubTextures[1]);
      this._backend.releaseTextureResource(this._pubTextures[2]);
      this._pubTextures = undefined;
      this._pubViews = undefined;
    }
    this._coreBgs = undefined;
    this._publishBgs = undefined;
  }

  private async _compileModule(label: string, code: string): Promise<GPUShaderModule> {
    const mod = this._backend.device.createShaderModule({ label, code });
    if (typeof mod.getCompilationInfo === 'function') {
      const info = await mod.getCompilationInfo();
      const err = info.messages.find((m) => m.type === 'error');
      if (err !== undefined) {
        throw new Error(`WGSL compile error in ${label}: ${err.message}`);
      }
    }
    return mod;
  }

  private async _initializeGpu(): Promise<void> {
    const device = this._backend.device;
    const [coreMod, smoothMod, transferMod, pubMod] = await Promise.all([
      this._compileModule('UrbanWind2D.core', urban2DCoreWgsl),
      this._compileModule('UrbanWind2D.smooth', urban2DSmoothWgsl),
      this._compileModule('UrbanWind2D.transfer', urban2DTransferWgsl),
      this._compileModule('UrbanWind2D.publish', urban2DPublishWgsl),
    ]);
    if (this._destroyed) {
      return;
    }

    const coreBgl = device.createBindGroupLayout({
      label: 'UrbanWind2D.core.bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const smoothBgl = device.createBindGroupLayout({
      label: 'UrbanWind2D.smooth.bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const transferBgl = device.createBindGroupLayout({
      label: 'UrbanWind2D.transfer.bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const pubBgl = device.createBindGroupLayout({
      label: 'UrbanWind2D.publish.bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        {
          binding: 5,
          visibility: GPUShaderStage.COMPUTE,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' },
        },
      ],
    });

    const corePl = device.createPipelineLayout({ bindGroupLayouts: [coreBgl] });
    const smoothPl = device.createPipelineLayout({ bindGroupLayouts: [smoothBgl] });
    const transferPl = device.createPipelineLayout({ bindGroupLayouts: [transferBgl] });
    const pubPl = device.createPipelineLayout({ bindGroupLayouts: [pubBgl] });

    const [advectU, advectV, divP, projU, projV, smoothP, restrictP, prolongP, pubP] = await Promise.all([
      device.createComputePipelineAsync({
        layout: corePl,
        compute: { module: coreMod, entryPoint: 'advectU2D' },
      }),
      device.createComputePipelineAsync({
        layout: corePl,
        compute: { module: coreMod, entryPoint: 'advectV2D' },
      }),
      device.createComputePipelineAsync({
        layout: corePl,
        compute: { module: coreMod, entryPoint: 'computeDivergence2D' },
      }),
      device.createComputePipelineAsync({
        layout: corePl,
        compute: { module: coreMod, entryPoint: 'projectU2D' },
      }),
      device.createComputePipelineAsync({
        layout: corePl,
        compute: { module: coreMod, entryPoint: 'projectV2D' },
      }),
      device.createComputePipelineAsync({
        layout: smoothPl,
        compute: { module: smoothMod, entryPoint: 'mgSmoothRB2D' },
      }),
      device.createComputePipelineAsync({
        layout: transferPl,
        compute: { module: transferMod, entryPoint: 'mgRestrict2D' },
      }),
      device.createComputePipelineAsync({
        layout: transferPl,
        compute: { module: transferMod, entryPoint: 'mgProlongAdd2D' },
      }),
      device.createComputePipelineAsync({
        layout: pubPl,
        compute: { module: pubMod, entryPoint: 'publish2D' },
      }),
    ]);

    if (this._destroyed) {
      return;
    }
    this._advectUPipeline = advectU;
    this._advectVPipeline = advectV;
    this._divPipeline = divP;
    this._projectUPipeline = projU;
    this._projectVPipeline = projV;
    this._smoothPipeline = smoothP;
    this._restrictPipeline = restrictP;
    this._prolongPipeline = prolongP;
    this._publishPipeline = pubP;

    // Allocate persistent GPU buffers & 3-slot 256x256x1 RGBA16F textures.
    const uBytes = (this._n + 1) * this._n * 4;
    const vBytes = this._n * (this._n + 1) * 4;
    const cellBytes = this._n * this._n * 4;
    const storageUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;

    this._coreParamsUbo = this._backend.createBufferResource({
      label: 'UrbanWind2D.coreParams',
      size: PARAMS_UBO_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._uBufs = [
      this._backend.createBufferResource({ label: 'UrbanWind2D.u0', size: uBytes, usage: storageUsage }),
      this._backend.createBufferResource({ label: 'UrbanWind2D.u1', size: uBytes, usage: storageUsage }),
    ];
    this._vBufs = [
      this._backend.createBufferResource({ label: 'UrbanWind2D.v0', size: vBytes, usage: storageUsage }),
      this._backend.createBufferResource({ label: 'UrbanWind2D.v1', size: vBytes, usage: storageUsage }),
    ];
    this._heightBuf = this._backend.createBufferResource({
      label: 'UrbanWind2D.heightField',
      size: cellBytes,
      usage: storageUsage,
    });

    // Build 6-level Multigrid buffers and pre-baked constant Red/Black UBOs.
    const rawParams = new ArrayBuffer(PARAMS_UBO_BYTES);
    const pU32 = new Uint32Array(rawParams);
    const pF32 = new Float32Array(rawParams);
    const levels: MgLevelGpu[] = [];

    for (let i = 0; i < URBAN_2D_MG_LEVELS.length; i++) {
      const n = URBAN_2D_MG_LEVELS[i]!;
      const bytes = n * n * 4;
      const phi = this._backend.createBufferResource({
        label: `UrbanWind2D.mg${i}.phi`,
        size: bytes,
        usage: storageUsage,
      });
      const rhs = this._backend.createBufferResource({
        label: `UrbanWind2D.mg${i}.rhs`,
        size: bytes,
        usage: storageUsage,
      });
      const solid = this._backend.createBufferResource({
        label: `UrbanWind2D.mg${i}.solid`,
        size: bytes,
        usage: storageUsage,
      });
      const redUbo = this._backend.createBufferResource({
        label: `UrbanWind2D.mg${i}.redUbo`,
        size: PARAMS_UBO_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      const blackUbo = this._backend.createBufferResource({
        label: `UrbanWind2D.mg${i}.blackUbo`,
        size: PARAMS_UBO_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });

      pU32[0] = this._n;
      pU32[1] = n;
      pU32[2] = Math.max(1, n >> 1);
      pF32[4] = this._cellSizeM * (this._n / n);
      pF32[5] = this._fixedDtSeconds;
      pF32[6] = this._sorOmega;
      pF32[7] = 1.0;

      pU32[3] = 0;
      device.queue.writeBuffer(redUbo, 0, rawParams);
      pU32[3] = 1;
      device.queue.writeBuffer(blackUbo, 0, rawParams);

      const smoothRedBg = device.createBindGroup({
        label: `UrbanWind2D.mg${i}.smoothRed`,
        layout: smoothBgl,
        entries: [
          { binding: 0, resource: { buffer: redUbo } },
          { binding: 1, resource: { buffer: rhs } },
          { binding: 2, resource: { buffer: solid } },
          { binding: 3, resource: { buffer: phi } },
        ],
      });
      const smoothBlackBg = device.createBindGroup({
        label: `UrbanWind2D.mg${i}.smoothBlack`,
        layout: smoothBgl,
        entries: [
          { binding: 0, resource: { buffer: blackUbo } },
          { binding: 1, resource: { buffer: rhs } },
          { binding: 2, resource: { buffer: solid } },
          { binding: 3, resource: { buffer: phi } },
        ],
      });

      levels.push({ n, phi, rhs, solid, redUbo, blackUbo, smoothRedBg, smoothBlackBg });
    }

    // Wire fine <-> coarse Multigrid transfer BindGroups with pre-baked transfer UBOs.
    for (let i = 0; i < levels.length - 1; i++) {
      const fine = levels[i]!;
      const coarse = levels[i + 1]!;
      const transferUbo = this._backend.createBufferResource({
        label: `UrbanWind2D.mg${i}.transferUbo`,
        size: PARAMS_UBO_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      pU32[0] = this._n;
      pU32[1] = fine.n;
      pU32[2] = coarse.n;
      pU32[3] = 0;
      pF32[4] = this._cellSizeM * (this._n / fine.n);
      pF32[5] = this._fixedDtSeconds;
      pF32[6] = this._sorOmega;
      pF32[7] = 1.0;
      device.queue.writeBuffer(transferUbo, 0, rawParams);

      const transferBg = device.createBindGroup({
        label: `UrbanWind2D.mg${i}.transferBg`,
        layout: transferBgl,
        entries: [
          { binding: 0, resource: { buffer: transferUbo } },
          { binding: 1, resource: { buffer: fine.phi } },
          { binding: 2, resource: { buffer: fine.rhs } },
          { binding: 3, resource: { buffer: fine.solid } },
          { binding: 4, resource: { buffer: coarse.solid } },
          { binding: 5, resource: { buffer: coarse.rhs } },
          { binding: 6, resource: { buffer: coarse.phi } },
        ],
      });
      levels[i] = { ...fine, transferUbo, transferBg };
    }
    this._mgLevels = levels;

    // Ping-pong core BindGroups
    const lvl0 = levels[0]!;
    this._coreBgs = [
      device.createBindGroup({
        label: 'UrbanWind2D.coreBg.0',
        layout: coreBgl,
        entries: [
          { binding: 0, resource: { buffer: this._coreParamsUbo } },
          { binding: 1, resource: { buffer: this._uBufs[0] } },
          { binding: 2, resource: { buffer: this._vBufs[0] } },
          { binding: 3, resource: { buffer: lvl0.solid } },
          { binding: 4, resource: { buffer: this._uBufs[1] } },
          { binding: 5, resource: { buffer: this._vBufs[1] } },
          { binding: 6, resource: { buffer: lvl0.rhs } },
          { binding: 7, resource: { buffer: lvl0.phi } },
        ],
      }),
      device.createBindGroup({
        label: 'UrbanWind2D.coreBg.1',
        layout: coreBgl,
        entries: [
          { binding: 0, resource: { buffer: this._coreParamsUbo } },
          { binding: 1, resource: { buffer: this._uBufs[1] } },
          { binding: 2, resource: { buffer: this._vBufs[1] } },
          { binding: 3, resource: { buffer: lvl0.solid } },
          { binding: 4, resource: { buffer: this._uBufs[0] } },
          { binding: 5, resource: { buffer: this._vBufs[0] } },
          { binding: 6, resource: { buffer: lvl0.rhs } },
          { binding: 7, resource: { buffer: lvl0.phi } },
        ],
      }),
    ];

    // 3-slot 256x256x1 RGBA16F published textures + pre-built publish BindGroups
    const texUsage =
      GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST;
    const t0 = this._backend.createTextureResource({
      label: 'UrbanWind2D.pub0',
      dimension: '3d',
      size: { width: this._n, height: this._n, depthOrArrayLayers: 1 },
      format: 'rgba16float',
      usage: texUsage,
    });
    const t1 = this._backend.createTextureResource({
      label: 'UrbanWind2D.pub1',
      dimension: '3d',
      size: { width: this._n, height: this._n, depthOrArrayLayers: 1 },
      format: 'rgba16float',
      usage: texUsage,
    });
    const t2 = this._backend.createTextureResource({
      label: 'UrbanWind2D.pub2',
      dimension: '3d',
      size: { width: this._n, height: this._n, depthOrArrayLayers: 1 },
      format: 'rgba16float',
      usage: texUsage,
    });
    this._pubTextures = [t0, t1, t2];
    this._pubViews = [
      this._backend.createTextureView(t0, { dimension: '3d' }),
      this._backend.createTextureView(t1, { dimension: '3d' }),
      this._backend.createTextureView(t2, { dimension: '3d' }),
    ];

    const makePubBgsForPing = (pingIdx: 0 | 1): [GPUBindGroup, GPUBindGroup, GPUBindGroup] => [
      device.createBindGroup({
        label: `UrbanWind2D.pubBg.p${pingIdx}.s0`,
        layout: pubBgl,
        entries: [
          { binding: 0, resource: { buffer: this._coreParamsUbo! } },
          { binding: 1, resource: { buffer: this._uBufs![pingIdx] } },
          { binding: 2, resource: { buffer: this._vBufs![pingIdx] } },
          { binding: 3, resource: { buffer: lvl0.solid } },
          { binding: 4, resource: { buffer: this._heightBuf! } },
          { binding: 5, resource: this._pubViews![0] },
        ],
      }),
      device.createBindGroup({
        label: `UrbanWind2D.pubBg.p${pingIdx}.s1`,
        layout: pubBgl,
        entries: [
          { binding: 0, resource: { buffer: this._coreParamsUbo! } },
          { binding: 1, resource: { buffer: this._uBufs![pingIdx] } },
          { binding: 2, resource: { buffer: this._vBufs![pingIdx] } },
          { binding: 3, resource: { buffer: lvl0.solid } },
          { binding: 4, resource: { buffer: this._heightBuf! } },
          { binding: 5, resource: this._pubViews![1] },
        ],
      }),
      device.createBindGroup({
        label: `UrbanWind2D.pubBg.p${pingIdx}.s2`,
        layout: pubBgl,
        entries: [
          { binding: 0, resource: { buffer: this._coreParamsUbo! } },
          { binding: 1, resource: { buffer: this._uBufs![pingIdx] } },
          { binding: 2, resource: { buffer: this._vBufs![pingIdx] } },
          { binding: 3, resource: { buffer: lvl0.solid } },
          { binding: 4, resource: { buffer: this._heightBuf! } },
          { binding: 5, resource: this._pubViews![2] },
        ],
      }),
    ];
    this._publishBgs = [makePubBgsForPing(0), makePubBgsForPing(1)];
    this._ready = true;
  }

  private _uploadObstacles(rast: RasterizedObstacles2D): void {
    const queue = this._backend.device.queue;
    queue.writeBuffer(
      this._heightBuf!,
      0,
      rast.heightField.buffer,
      rast.heightField.byteOffset,
      rast.heightField.byteLength
    );
    for (let i = 0; i < this._mgLevels.length; i++) {
      const solidArr = rast.solidPyramid[i]!;
      queue.writeBuffer(
        this._mgLevels[i]!.solid,
        0,
        solidArr.buffer,
        solidArr.byteOffset,
        solidArr.byteLength
      );
    }
  }
}
