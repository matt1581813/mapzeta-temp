/**
 * MapZeta M3-B `disaster-clipmap-3d` Dual-Nested 3D MAC + Weighted 5-Level Multigrid Solver.
 *
 * Converged specification (post Astra 6.3 Max critique):
 * - L1 Outer Coarse Grid: `64 x 64 x 48` @ `16 x 16 x 16 m` (covers `1024 x 1024 x 768 m`, isotropic 1:1:1).
 * - L0 Inner Hero Grid:   `64 x 64 x 80` @ `4 x 4 x 8 m`   (covers `256 x 256 x 640 m`, 112 m ceiling margin above 528 m China Zun).
 * - Exact power-of-two refinement ratio: `4 : 4 : 2` across X : Y : Z; 5-level Multigrid divides cleanly on both grids.
 * - Z-Atlas publication: 3-slot `64 x 64 x 128` RGBA16F (`z 0..79` = L0, `z 80..127` = L1), 0 extra consumer slots.
 * - One-way `L1 -> L0` boundary velocity coupling (no delayed two-way oscillation or double-counted vortex forcing).
 * - 16 m integer Grid Snapping for L0 inner focus tracking (1 L1 cell = 4 L0 cells) with homogeneous `V0 = V1 = Candidate` reset.
 * - 8-frame time-slicing (`slice 0..7`) with strict `FrameTransaction` `settle(submitted)` rollback.
 */

import type {
  NormalizedWindFieldConfiguration,
  NormalizedWindObstacleBox,
  Vec3Tuple,
} from '../../../../shared/wind/WindFieldProtocol.js';
import type { WindTangentBasis } from '../../../../shared/wind/WindMath.js';
import type { SceneWindGpuBackend, SceneWindSolver, SceneWindVolumeEndpoints } from '../SceneWindHub.js';
import clipmap3DAdvectWgsl from './shaders/clipmap3DAdvect.wgsl';
import clipmap3DDivProjWgsl from './shaders/clipmap3DDivProj.wgsl';
import clipmap3DSmoothWgsl from './shaders/clipmap3DSmooth.wgsl';
import clipmap3DTransferWgsl from './shaders/clipmap3DTransfer.wgsl';
import clipmap3DPublishWgsl from './shaders/clipmap3DPublish.wgsl';

export const CLIPMAP_L0_DIMS = Object.freeze([64, 64, 80] as const);
export const CLIPMAP_L0_CELL_M = Object.freeze([4, 4, 8] as const);
export const CLIPMAP_L0_EXTENT_M = Object.freeze([256, 256, 640] as const);

export const CLIPMAP_L1_DIMS = Object.freeze([64, 64, 48] as const);
export const CLIPMAP_L1_CELL_M = Object.freeze([16, 16, 16] as const);
export const CLIPMAP_L1_EXTENT_M = Object.freeze([1024, 1024, 768] as const);

export const CLIPMAP_ATLAS_SPLIT_NZ0 = 80;
export const CLIPMAP_ATLAS_TOTAL_NZ = 128;
export const CLIPMAP_GRID_SNAP_M = 16;
export const CLIPMAP_TIME_SLICES = 8;

const ADVECT_UBO_BYTES = 192; // 12 x vec4
const DIVPROJ_UBO_BYTES = 32; // 2 x vec4
const SMOOTH_UBO_BYTES = 32; // 2 x vec4
const TRANSFER_UBO_BYTES = 48; // 3 x vec4
const PUBLISH_UBO_BYTES = 64; // 4 x vec4
const DEFAULT_MAX_SPEED_MPS = 165;

export interface ClipmapWind3DSolverOptions {
  /** Fixed simulation time step per completed 8-slice cycle (default 0.03333 s -> 30 Hz physics). */
  readonly fixedDtSeconds?: number | undefined;
  /** Number of time-slices (1..8) encoded per `beginFrame` call (default 1 = 8-frame time-slicing). */
  readonly slicesPerFrame?: number | undefined;
  /** Red-Black SOR omega weight (default 1.32). */
  readonly sorOmega?: number | undefined;
}

export interface RasterizedObstacles3D {
  readonly dims: readonly [number, number, number];
  readonly solidPyramid: readonly Uint32Array[];
  readonly solidCellCount: number;
}

/**
 * Snap the L0 inner Clipmap minimum corner (ENU) to exact 16 m multiples (1 L1 cell = 4 L0 cells),
 * clamped safely inside L1 with at least 2 coarse L1 cells (32 m) margin on every horizontal side.
 */
export function computeSnappedInnerOrigin(
  focusEnuM: Vec3Tuple,
  groundOffsetM: number
): readonly [number, number, number] {
  const halfOuterX = CLIPMAP_L1_EXTENT_M[0] * 0.5; // 512
  const halfOuterY = CLIPMAP_L1_EXTENT_M[1] * 0.5; // 512
  const innerSpanX = CLIPMAP_L0_EXTENT_M[0]; // 256
  const innerSpanY = CLIPMAP_L0_EXTENT_M[1]; // 256
  const margin = CLIPMAP_GRID_SNAP_M * 2; // 32 m

  const minAllowedX = -halfOuterX + margin;
  const maxAllowedX = halfOuterX - margin - innerSpanX;
  const minAllowedY = -halfOuterY + margin;
  const maxAllowedY = halfOuterY - margin - innerSpanY;

  const rawMinX = focusEnuM[0] - innerSpanX * 0.5;
  const rawMinY = focusEnuM[1] - innerSpanY * 0.5;

  const snappedX = Math.round(rawMinX / CLIPMAP_GRID_SNAP_M) * CLIPMAP_GRID_SNAP_M;
  const snappedY = Math.round(rawMinY / CLIPMAP_GRID_SNAP_M) * CLIPMAP_GRID_SNAP_M;

  return Object.freeze([
    Math.min(maxAllowedX, Math.max(minAllowedX, snappedX)),
    Math.min(maxAllowedY, Math.max(minAllowedY, snappedY)),
    groundOffsetM,
  ] as const);
}

/**
 * Rasterize rotated 3D architectural OBB obstacles onto a 3D grid `(nx, ny, nz)` and construct
 * a 5-level Multigrid solid pyramid (a coarse cell is solid only if all 8 fine children are solid).
 */
export function rasterizeObstacles3D(
  obstacles: readonly NormalizedWindObstacleBox[],
  dims: readonly [number, number, number],
  minEnuM: Vec3Tuple,
  cellSizeM: readonly [number, number, number],
  mgLevels = 5
): RasterizedObstacles3D {
  const [nx, ny, nz] = dims;
  const [hx, hy, hz] = cellSizeM;
  const solid0 = new Uint32Array(nx * ny * nz);
  let solidCellCount = 0;

  if (obstacles.length > 0) {
    const prepared = obstacles.map((box) => ({
      cx: box.centerEnuM[0],
      cy: box.centerEnuM[1],
      cz: box.centerEnuM[2],
      hx: box.halfExtentsM[0],
      hy: box.halfExtentsM[1],
      hz: box.halfExtentsM[2],
      cosY: Math.cos(-box.yawRad),
      sinY: Math.sin(-box.yawRad),
      rXY: Math.hypot(box.halfExtentsM[0], box.halfExtentsM[1]),
    }));

    for (let iz = 0; iz < nz; iz++) {
      const pz = minEnuM[2] + (iz + 0.5) * hz;
      const zOff = iz * ny * nx;
      for (let iy = 0; iy < ny; iy++) {
        const py = minEnuM[1] + (iy + 0.5) * hy;
        const yOff = zOff + iy * nx;
        for (let ix = 0; ix < nx; ix++) {
          const px = minEnuM[0] + (ix + 0.5) * hx;
          let hit = false;
          for (let k = 0; k < prepared.length; k++) {
            const ob = prepared[k]!;
            if (Math.abs(pz - ob.cz) > ob.hz) {
              continue;
            }
            const dx = px - ob.cx;
            const dy = py - ob.cy;
            if (Math.abs(dx) > ob.rXY || Math.abs(dy) > ob.rXY) {
              continue;
            }
            const lx = dx * ob.cosY - dy * ob.sinY;
            const ly = dx * ob.sinY + dy * ob.cosY;
            if (Math.abs(lx) <= ob.hx && Math.abs(ly) <= ob.hy) {
              hit = true;
              break;
            }
          }
          if (hit) {
            solid0[yOff + ix] = 1;
            solidCellCount += 1;
          }
        }
      }
    }
  }

  const solidPyramid: Uint32Array[] = [solid0];
  let fine = solid0;
  let fxN = nx;
  let fyN = ny;
  let fzN = nz;
  for (let lvl = 1; lvl < mgLevels; lvl++) {
    const cxN = fxN >> 1;
    const cyN = fyN >> 1;
    const czN = fzN >> 1;
    const coarse = new Uint32Array(cxN * cyN * czN);
    for (let cz = 0; cz < czN; cz++) {
      for (let cy = 0; cy < cyN; cy++) {
        for (let cx = 0; cx < cxN; cx++) {
          const fx = cx * 2;
          const fy = cy * 2;
          const fz = cz * 2;
          let allSolid = true;
          for (let dz = 0; dz < 2 && allSolid; dz++) {
            for (let dy = 0; dy < 2 && allSolid; dy++) {
              const row = ((fz + dz) * fyN + (fy + dy)) * fxN + fx;
              if (fine[row] === 0 || fine[row + 1] === 0) {
                allSolid = false;
              }
            }
          }
          coarse[(cz * cyN + cy) * cxN + cx] = allSolid ? 1 : 0;
        }
      }
    }
    solidPyramid.push(coarse);
    fine = coarse;
    fxN = cxN;
    fyN = cyN;
    fzN = czN;
  }

  return { dims, solidPyramid, solidCellCount };
}

function obstacleFingerprint3D(
  obstacles: readonly NormalizedWindObstacleBox[],
  groundOffsetM: number
): string {
  if (obstacles.length === 0) {
    return `empty:${groundOffsetM.toFixed(2)}`;
  }
  let s = `${obstacles.length}:${groundOffsetM.toFixed(2)}`;
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i]!;
    s += `|${o.centerEnuM[0].toFixed(2)},${o.centerEnuM[1].toFixed(2)},${o.centerEnuM[2].toFixed(2)},${o.halfExtentsM[0].toFixed(2)},${o.halfExtentsM[1].toFixed(2)},${o.halfExtentsM[2].toFixed(2)},${o.yawRad.toFixed(3)}`;
  }
  return s;
}

interface MgLevel3DGpu {
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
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

interface ClipmapLayerGpu {
  readonly name: string;
  readonly dims: readonly [number, number, number];
  readonly cellM: readonly [number, number, number];
  readonly zAtlasOffset: number;
  readonly advectUbo: GPUBuffer;
  readonly divProjUbo: GPUBuffer;
  readonly publishUbo: GPUBuffer;
  readonly uBufs: [GPUBuffer, GPUBuffer];
  readonly vBufs: [GPUBuffer, GPUBuffer];
  readonly wBufs: [GPUBuffer, GPUBuffer];
  readonly mgLevels: MgLevel3DGpu[];
  readonly advectBgs: [GPUBindGroup, GPUBindGroup];
  readonly divProjBgs: [GPUBindGroup, GPUBindGroup];
  readonly publishBgs: [
    [GPUBindGroup, GPUBindGroup, GPUBindGroup],
    [GPUBindGroup, GPUBindGroup, GPUBindGroup],
  ];
  ping: number;
}

/**
 * Dual-nested `64x64x80 (L0) + 64x64x48 (L1)` 3D Clipmap CFD solver with 8-frame time-slicing and Z-Atlas publication.
 */
export class ClipmapWind3DSolver implements SceneWindSolver {
  readonly mode = 'disaster-clipmap-3d' as const;

  private readonly _backend: SceneWindGpuBackend;
  private readonly _fixedDtSeconds: number;
  private readonly _slicesPerFrame: number;
  private readonly _sorOmega: number;

  private _destroyed = false;
  private _ready = false;
  private _preparing: Promise<void> | undefined;

  // Shared GPU pipelines
  private _advectUPipeline: GPUComputePipeline | undefined;
  private _advectVPipeline: GPUComputePipeline | undefined;
  private _advectWPipeline: GPUComputePipeline | undefined;
  private _divPipeline: GPUComputePipeline | undefined;
  private _projUPipeline: GPUComputePipeline | undefined;
  private _projVPipeline: GPUComputePipeline | undefined;
  private _projWPipeline: GPUComputePipeline | undefined;
  private _smoothPipeline: GPUComputePipeline | undefined;
  private _restrictPipeline: GPUComputePipeline | undefined;
  private _prolongPipeline: GPUComputePipeline | undefined;
  private _publishPipeline: GPUComputePipeline | undefined;

  private _l1Sampler: GPUSampler | undefined;
  private _atlasTextures: [GPUTexture, GPUTexture, GPUTexture] | undefined;
  private _atlasViews: [GPUTextureView, GPUTextureView, GPUTextureView] | undefined;
  private _atlasReadBgs: [GPUBindGroup, GPUBindGroup, GPUBindGroup] | undefined;

  private _l1: ClipmapLayerGpu | undefined;
  private _l0: ClipmapLayerGpu | undefined;

  // Committed transactional state
  private _sliceIndex = 0;
  private _slotV0 = 0;
  private _slotV1 = 0;
  private _slotCand = 1;
  private _hasPublishedOnce = false;
  private _topologyGeneration = 1;
  private _simTimeSeconds = 0;
  private _t0Seconds = 0;
  private _t1Seconds = 0;
  private _lastFrameDispatches = 0;
  private _lastObstacleFp = '';
  private _lastVortexEnabled: boolean | undefined;
  private _innerOriginEnu: [number, number, number] = [-128, -128, 0];
  private _groundOffsetM = 0;
  private _cycleTopologyReset = false;

  // Pending transaction state (reused in place, zero per-frame allocations)
  private _pendingActive = false;
  private _pendingNextSlice = 0;
  private _pendingL1Ping = 0;
  private _pendingL0Ping = 0;
  private _pendingCompletedCycle = false;
  private _pendingCycleTopologyReset = false;
  private _pendingCycleWasTopoReset = false;
  private _pendingNextSlotV0 = 0;
  private _pendingNextSlotV1 = 0;
  private _pendingNextSlotCand = 1;
  private _pendingNextSimTime = 0;
  private _pendingNextT0 = 0;
  private _pendingNextT1 = 0;
  private _pendingInnerOrigin: [number, number, number] = [-128, -128, 0];

  // Reusable staging buffers
  private readonly _advectRaw = new ArrayBuffer(ADVECT_UBO_BYTES);
  private readonly _advectU32 = new Uint32Array(this._advectRaw);
  private readonly _advectF32 = new Float32Array(this._advectRaw);
  private readonly _pubRaw = new ArrayBuffer(PUBLISH_UBO_BYTES);
  private readonly _pubU32 = new Uint32Array(this._pubRaw);
  private readonly _pubF32 = new Float32Array(this._pubRaw);

  private _publication: SceneWindVolumeEndpoints | undefined;

  constructor(backend: SceneWindGpuBackend, options: ClipmapWind3DSolverOptions = {}) {
    this._backend = backend;
    this._fixedDtSeconds = options.fixedDtSeconds ?? 1 / 30;
    this._slicesPerFrame = Math.min(
      CLIPMAP_TIME_SLICES,
      Math.max(1, Math.floor(options.slicesPerFrame ?? 1))
    );
    this._sorOmega = options.sorOmega ?? 1.32;
  }

  get ready(): boolean {
    return this._ready;
  }

  /** Disaster 3D CFD remains actively time-slicing while disaster mode is engaged. */
  get sleeping(): boolean {
    return false;
  }

  get currentSliceIndex(): number {
    return this._sliceIndex;
  }

  get lastFrameDispatches(): number {
    return this._lastFrameDispatches;
  }

  get innerOriginEnu(): Vec3Tuple {
    return this._innerOriginEnu;
  }

  get publication(): SceneWindVolumeEndpoints | undefined {
    return this._publication;
  }

  /** Asynchronously compile all 5 WGSL modules (1 `getCompilationInfo` each) and allocate L0 + L1 + 3-slot Z-Atlas. */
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
   * Encode `slicesPerFrame` (default 1 of 8) slices into `encoder`, advancing the 3-slot Z-Atlas
   * only when slice 7 completes AND `settle(true)` is called.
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

    const obstacleFp = obstacleFingerprint3D(config.obstacles, config.groundOffsetM);
    const snappedInner = computeSnappedInnerOrigin(config.focusEnuM, config.groundOffsetM);
    const innerMoved =
      snappedInner[0] !== this._innerOriginEnu[0] ||
      snappedInner[1] !== this._innerOriginEnu[1] ||
      snappedInner[2] !== this._innerOriginEnu[2];
    const obstaclesChanged = obstacleFp !== this._lastObstacleFp;
    const vortexToggled =
      this._lastVortexEnabled !== undefined && this._lastVortexEnabled !== config.localVortex.enabled;

    let nextInnerOrigin: [number, number, number] = [
      this._innerOriginEnu[0],
      this._innerOriginEnu[1],
      this._innerOriginEnu[2],
    ];
    let cycleTopoReset = this._cycleTopologyReset;

    // Only apply obstacle / Grid-Snapping / vortex-toggle topology refreshes cleanly at cycle boundary (slice 0).
    if (
      this._sliceIndex === 0 &&
      (obstaclesChanged || innerMoved || vortexToggled || !this._hasPublishedOnce)
    ) {
      nextInnerOrigin = [snappedInner[0], snappedInner[1], snappedInner[2]];
      this._groundOffsetM = config.groundOffsetM;
      const outerMin: Vec3Tuple = [
        -CLIPMAP_L1_EXTENT_M[0] * 0.5,
        -CLIPMAP_L1_EXTENT_M[1] * 0.5,
        config.groundOffsetM,
      ];

      if (obstaclesChanged || !this._hasPublishedOnce) {
        const rastL1 = rasterizeObstacles3D(
          config.obstacles,
          CLIPMAP_L1_DIMS,
          outerMin,
          CLIPMAP_L1_CELL_M,
          5
        );
        this._uploadLayerObstacles(this._l1!, rastL1);
      }
      if (obstaclesChanged || innerMoved || !this._hasPublishedOnce) {
        const rastL0 = rasterizeObstacles3D(
          config.obstacles,
          CLIPMAP_L0_DIMS,
          nextInnerOrigin,
          CLIPMAP_L0_CELL_M,
          5
        );
        this._uploadLayerObstacles(this._l0!, rastL0);
      }
      this._lastObstacleFp = obstacleFp;
      this._lastVortexEnabled = config.localVortex.enabled;
      cycleTopoReset = true;
    }

    const parentWindEnu: Vec3Tuple = [
      parentWindEcef[0] * basis.east[0] +
        parentWindEcef[1] * basis.east[1] +
        parentWindEcef[2] * basis.east[2],
      parentWindEcef[0] * basis.north[0] +
        parentWindEcef[1] * basis.north[1] +
        parentWindEcef[2] * basis.north[2],
      parentWindEcef[0] * basis.up[0] + parentWindEcef[1] * basis.up[1] + parentWindEcef[2] * basis.up[2],
    ];

    let curSlice = this._sliceIndex;
    let l1Ping = this._l1!.ping;
    let l0Ping = this._l0!.ping;
    let totalDispatches = 0;
    let completedCycle = false;

    const warmStartCycle = !this._hasPublishedOnce || cycleTopoReset;

    for (let s = 0; s < this._slicesPerFrame; s++) {
      const sliceToRun = curSlice;
      const result = this._encodeSlice(
        encoder,
        sliceToRun,
        l1Ping,
        l0Ping,
        nextInnerOrigin,
        config,
        basis,
        parentWindEnu,
        warmStartCycle
      );
      totalDispatches += result.dispatches;
      l1Ping = result.l1Ping;
      l0Ping = result.l0Ping;

      curSlice += 1;
      if (curSlice >= CLIPMAP_TIME_SLICES) {
        curSlice = 0;
        completedCycle = true;
        break;
      }
    }

    this._lastFrameDispatches = totalDispatches;
    this._pendingActive = true;
    this._pendingNextSlice = curSlice;
    this._pendingL1Ping = l1Ping;
    this._pendingL0Ping = l0Ping;
    this._pendingCompletedCycle = completedCycle;
    this._pendingCycleTopologyReset = completedCycle ? false : cycleTopoReset;
    this._pendingCycleWasTopoReset = cycleTopoReset;
    this._pendingInnerOrigin[0] = nextInnerOrigin[0];
    this._pendingInnerOrigin[1] = nextInnerOrigin[1];
    this._pendingInnerOrigin[2] = nextInnerOrigin[2];

    if (completedCycle) {
      const nextSimTime = this._hasPublishedOnce
        ? this._simTimeSeconds + this._fixedDtSeconds
        : requestedTimeSeconds;
      this._pendingNextSimTime = nextSimTime;
      if (!this._hasPublishedOnce || cycleTopoReset) {
        // Homogeneous snapshot invariant: initial / grid-snap / obstacle-change publishes V0 = V1 = Candidate.
        this._pendingNextSlotV0 = this._slotCand;
        this._pendingNextSlotV1 = this._slotCand;
        this._pendingNextSlotCand = (this._slotCand + 1) % 3;
        this._pendingNextT0 = nextSimTime;
        this._pendingNextT1 = nextSimTime;
      } else {
        const nextV0 = this._slotV1;
        const nextV1 = this._slotCand;
        const nextCand = [0, 1, 2].find((i) => i !== nextV0 && i !== nextV1) ?? 0;
        this._pendingNextSlotV0 = nextV0;
        this._pendingNextSlotV1 = nextV1;
        this._pendingNextSlotCand = nextCand;
        this._pendingNextT0 = this._t1Seconds;
        this._pendingNextT1 = nextSimTime;
      }
    }
  }

  /** Commit or discard the pending time-slice(s) and optional Z-Atlas slot swap upon `queue.submit()`. */
  settle(submitted: boolean): void {
    if (!this._pendingActive) {
      return;
    }
    this._pendingActive = false;
    if (!submitted || this._destroyed) {
      return;
    }

    this._sliceIndex = this._pendingNextSlice;
    this._l1!.ping = this._pendingL1Ping;
    this._l0!.ping = this._pendingL0Ping;
    this._innerOriginEnu[0] = this._pendingInnerOrigin[0];
    this._innerOriginEnu[1] = this._pendingInnerOrigin[1];
    this._innerOriginEnu[2] = this._pendingInnerOrigin[2];

    const wasTopoReset = this._pendingCycleWasTopoReset;
    this._cycleTopologyReset = this._pendingCycleTopologyReset;

    if (!this._pendingCompletedCycle) {
      return;
    }

    this._slotV0 = this._pendingNextSlotV0;
    this._slotV1 = this._pendingNextSlotV1;
    this._slotCand = this._pendingNextSlotCand;
    this._hasPublishedOnce = true;
    this._simTimeSeconds = this._pendingNextSimTime;
    this._t0Seconds = this._pendingNextT0;
    this._t1Seconds = this._pendingNextT1;
    if (wasTopoReset) {
      this._topologyGeneration += 1;
    }

    this._publication = Object.freeze({
      mode: 'disaster-clipmap-3d',
      view0: this._atlasViews![this._slotV0]!,
      view1: this._atlasViews![this._slotV1]!,
      cellSizeM: CLIPMAP_L0_CELL_M[0],
      outerMinEnuM: Object.freeze([
        -CLIPMAP_L1_EXTENT_M[0] * 0.5,
        -CLIPMAP_L1_EXTENT_M[1] * 0.5,
        this._groundOffsetM,
      ] as const),
      outerExtentM: CLIPMAP_L1_EXTENT_M,
      innerMinEnuM: Object.freeze([
        this._innerOriginEnu[0],
        this._innerOriginEnu[1],
        this._innerOriginEnu[2],
      ] as const),
      innerExtentM: CLIPMAP_L0_EXTENT_M,
      atlasSplitNz0: CLIPMAP_ATLAS_SPLIT_NZ0,
      atlasTotalNz: CLIPMAP_ATLAS_TOTAL_NZ,
      featherHorizM: 24,
      featherTopM: 32,
      modeBlend: 1.0,
      t0Seconds: this._t0Seconds,
      t1Seconds: this._t1Seconds,
      topologyGeneration: this._topologyGeneration,
      sleeping: false,
      sourceKind: 'gpu-cfd',
    });
  }

  /** Immediately release every 3D buffer, Multigrid level, sampler, and Z-Atlas texture (reclaims ~45 MiB). */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._ready = false;
    this._pendingActive = false;
    this._publication = undefined;

    this._releaseLayer(this._l1);
    this._releaseLayer(this._l0);
    this._l1 = undefined;
    this._l0 = undefined;

    if (this._atlasTextures !== undefined) {
      this._backend.releaseTextureResource(this._atlasTextures[0]);
      this._backend.releaseTextureResource(this._atlasTextures[1]);
      this._backend.releaseTextureResource(this._atlasTextures[2]);
      this._atlasTextures = undefined;
      this._atlasViews = undefined;
      this._atlasReadBgs = undefined;
    }
    if (this._l1Sampler !== undefined) {
      this._backend.releaseSamplerResource(this._l1Sampler);
      this._l1Sampler = undefined;
    }
  }

  private _encodeSlice(
    encoder: GPUCommandEncoder,
    sliceIndex: number,
    l1Ping: number,
    l0Ping: number,
    innerOrigin: Vec3Tuple,
    config: NormalizedWindFieldConfiguration,
    basis: WindTangentBasis,
    parentWindEnu: Vec3Tuple,
    warmStartCycle: boolean
  ): { readonly dispatches: number; readonly l1Ping: number; readonly l0Ping: number } {
    const l1 = this._l1!;
    const l0 = this._l0!;
    const outerMin: Vec3Tuple = [
      -CLIPMAP_L1_EXTENT_M[0] * 0.5,
      -CLIPMAP_L1_EXTENT_M[1] * 0.5,
      config.groundOffsetM,
    ];
    let dispatches = 0;

    if (sliceIndex === 0) {
      // Slice 0: L1 Advect + Vortex + Divergence (warm-start on first cycle or topology reset)
      this._writeAdvectUbo(l1, outerMin, outerMin, false, warmStartCycle, config, basis, parentWindEnu);
      const nextL1Ping = 1 - l1Ping;
      const pass = encoder.beginComputePass({ label: 'Clipmap3D.s0.L1.advectDiv' });
      dispatches += this._dispatchAdvectAndDiv(pass, l1, l1Ping, this._atlasReadBgs![this._slotV1]!);
      pass.end();
      return { dispatches, l1Ping: nextL1Ping, l0Ping };
    }

    if (sliceIndex === 1) {
      // Slice 1: L1 5-level Multigrid V-cycle 1
      const pass = encoder.beginComputePass({ label: 'Clipmap3D.s1.L1.mgV1' });
      dispatches += this._dispatchVCycle3D(pass, l1, 0, 4, true, true);
      pass.end();
      return { dispatches, l1Ping, l0Ping };
    }

    if (sliceIndex === 2) {
      // Slice 2: L1 V-cycle 2 + Project + Publish L1 into Candidate Atlas [z 80..127]
      this._writePublishUbo(l1, basis);
      const pass = encoder.beginComputePass({ label: 'Clipmap3D.s2.L1.mgV2ProjPub' });
      dispatches += this._dispatchVCycle3D(pass, l1, 0, 4, true, true);
      dispatches += this._dispatchProjectAndPublish(pass, l1, l1Ping, this._slotCand);
      pass.end();
      return { dispatches, l1Ping, l0Ping };
    }

    if (sliceIndex === 3) {
      // Slice 3: L0 Advect (sampling fresh L1 boundary from Candidate Atlas [80..127]) + Vortex + Divergence
      this._writeAdvectUbo(l0, innerOrigin, outerMin, true, warmStartCycle, config, basis, parentWindEnu);
      const nextL0Ping = 1 - l0Ping;
      const pass = encoder.beginComputePass({ label: 'Clipmap3D.s3.L0.advectDiv' });
      dispatches += this._dispatchAdvectAndDiv(pass, l0, l0Ping, this._atlasReadBgs![this._slotCand]!);
      pass.end();
      return { dispatches, l1Ping, l0Ping: nextL0Ping };
    }

    if (sliceIndex === 4) {
      // Slice 4: L0 Weighted Anisotropic Multigrid V-cycle 1 downward + coarsest solve
      const pass = encoder.beginComputePass({ label: 'Clipmap3D.s4.L0.mgV1Down' });
      dispatches += this._dispatchVCycle3D(pass, l0, 0, 4, true, false);
      pass.end();
      return { dispatches, l1Ping, l0Ping };
    }

    if (sliceIndex === 5) {
      // Slice 5: L0 V-cycle 1 upward + V-cycle 2 downward
      const pass = encoder.beginComputePass({ label: 'Clipmap3D.s5.L0.mgV1UpV2Down' });
      dispatches += this._dispatchVCycle3D(pass, l0, 0, 4, false, true);
      dispatches += this._dispatchVCycle3D(pass, l0, 0, 4, true, false);
      pass.end();
      return { dispatches, l1Ping, l0Ping };
    }

    if (sliceIndex === 6) {
      // Slice 6: L0 V-cycle 2 upward
      const pass = encoder.beginComputePass({ label: 'Clipmap3D.s6.L0.mgV2Up' });
      dispatches += this._dispatchVCycle3D(pass, l0, 0, 4, false, true);
      pass.end();
      return { dispatches, l1Ping, l0Ping };
    }

    // Slice 7: L0 Project + Publish L0 into Candidate Atlas [z 0..79]
    this._writePublishUbo(l0, basis);
    const pass = encoder.beginComputePass({ label: 'Clipmap3D.s7.L0.projPub' });
    dispatches += this._dispatchProjectAndPublish(pass, l0, l0Ping, this._slotCand);
    pass.end();
    return { dispatches, l1Ping, l0Ping };
  }

  private _dispatchAdvectAndDiv(
    pass: GPUComputePassEncoder,
    layer: ClipmapLayerGpu,
    inPing: number,
    atlasReadBg: GPUBindGroup
  ): number {
    const [nx, ny, nz] = layer.dims;
    const wgx = Math.ceil(nx / 4);
    const wgy = Math.ceil(ny / 4);
    const wgz = Math.ceil(nz / 4);
    const advBg = layer.advectBgs[inPing]!;
    const outPing = 1 - inPing;

    pass.setBindGroup(0, advBg);
    pass.setBindGroup(1, atlasReadBg);

    pass.setPipeline(this._advectUPipeline!);
    pass.dispatchWorkgroups(Math.ceil((nx + 1) / 4), wgy, wgz);

    pass.setPipeline(this._advectVPipeline!);
    pass.dispatchWorkgroups(wgx, Math.ceil((ny + 1) / 4), wgz);

    pass.setPipeline(this._advectWPipeline!);
    pass.dispatchWorkgroups(wgx, wgy, Math.ceil((nz + 1) / 4));

    pass.setPipeline(this._divPipeline!);
    pass.setBindGroup(0, layer.divProjBgs[outPing]!);
    pass.dispatchWorkgroups(wgx, wgy, wgz);
    return 4;
  }

  private _dispatchVCycle3D(
    pass: GPUComputePassEncoder,
    layer: ClipmapLayerGpu,
    topLevel: number,
    bottomLevel: number,
    doDown: boolean,
    doUp: boolean
  ): number {
    let dispatches = 0;
    if (doDown) {
      for (let lvl = topLevel; lvl < bottomLevel; lvl++) {
        const L = layer.mgLevels[lvl]!;
        const wgx = Math.ceil(L.nx / 4);
        const wgy = Math.ceil(L.ny / 4);
        const wgz = Math.ceil(L.nz / 4);
        pass.setPipeline(this._smoothPipeline!);
        for (let s = 0; s < 2; s++) {
          pass.setBindGroup(0, L.smoothRedBg);
          pass.dispatchWorkgroups(wgx, wgy, wgz);
          pass.setBindGroup(0, L.smoothBlackBg);
          pass.dispatchWorkgroups(wgx, wgy, wgz);
          dispatches += 2;
        }
        const C = layer.mgLevels[lvl + 1]!;
        pass.setPipeline(this._restrictPipeline!);
        pass.setBindGroup(0, L.transferBg!);
        pass.dispatchWorkgroups(Math.ceil(C.nx / 4), Math.ceil(C.ny / 4), Math.ceil(C.nz / 4));
        dispatches += 1;
      }
      const coarsest = layer.mgLevels[bottomLevel]!;
      const cWgX = Math.ceil(coarsest.nx / 4);
      const cWgY = Math.ceil(coarsest.ny / 4);
      const cWgZ = Math.ceil(coarsest.nz / 4);
      pass.setPipeline(this._smoothPipeline!);
      for (let s = 0; s < 8; s++) {
        pass.setBindGroup(0, coarsest.smoothRedBg);
        pass.dispatchWorkgroups(cWgX, cWgY, cWgZ);
        pass.setBindGroup(0, coarsest.smoothBlackBg);
        pass.dispatchWorkgroups(cWgX, cWgY, cWgZ);
        dispatches += 2;
      }
    }
    if (doUp) {
      for (let lvl = bottomLevel - 1; lvl >= topLevel; lvl--) {
        const L = layer.mgLevels[lvl]!;
        const wgx = Math.ceil(L.nx / 4);
        const wgy = Math.ceil(L.ny / 4);
        const wgz = Math.ceil(L.nz / 4);
        pass.setPipeline(this._prolongPipeline!);
        pass.setBindGroup(0, L.transferBg!);
        pass.dispatchWorkgroups(wgx, wgy, wgz);
        dispatches += 1;

        pass.setPipeline(this._smoothPipeline!);
        for (let s = 0; s < 2; s++) {
          pass.setBindGroup(0, L.smoothRedBg);
          pass.dispatchWorkgroups(wgx, wgy, wgz);
          pass.setBindGroup(0, L.smoothBlackBg);
          pass.dispatchWorkgroups(wgx, wgy, wgz);
          dispatches += 2;
        }
      }
    }
    return dispatches;
  }

  private _dispatchProjectAndPublish(
    pass: GPUComputePassEncoder,
    layer: ClipmapLayerGpu,
    activePing: number,
    candSlot: number
  ): number {
    const [nx, ny, nz] = layer.dims;
    const wgx = Math.ceil(nx / 4);
    const wgy = Math.ceil(ny / 4);
    const wgz = Math.ceil(nz / 4);

    pass.setBindGroup(0, layer.divProjBgs[activePing]!);
    pass.setPipeline(this._projUPipeline!);
    pass.dispatchWorkgroups(Math.ceil((nx + 1) / 4), wgy, wgz);

    pass.setPipeline(this._projVPipeline!);
    pass.dispatchWorkgroups(wgx, Math.ceil((ny + 1) / 4), wgz);

    pass.setPipeline(this._projWPipeline!);
    pass.dispatchWorkgroups(wgx, wgy, Math.ceil((nz + 1) / 4));

    pass.setPipeline(this._publishPipeline!);
    pass.setBindGroup(0, layer.publishBgs[activePing]![candSlot]!);
    pass.dispatchWorkgroups(wgx, wgy, wgz);
    return 4;
  }

  private _writeAdvectUbo(
    layer: ClipmapLayerGpu,
    gridMinEnu: Vec3Tuple,
    outerMinEnu: Vec3Tuple,
    useL1Boundary: boolean,
    warmStart: boolean,
    config: NormalizedWindFieldConfiguration,
    basis: WindTangentBasis,
    parentWindEnu: Vec3Tuple
  ): void {
    const u32 = this._advectU32;
    const f32 = this._advectF32;
    const vor = config.localVortex;
    let flags = 0;
    if (useL1Boundary) {
      flags |= 1;
    }
    if (vor.enabled) {
      flags |= 2;
      if (vor.kind === 'microburst') {
        flags |= 4;
      }
    }
    if (warmStart) {
      flags |= 8;
    }

    // 0x00: dims
    u32[0] = layer.dims[0];
    u32[1] = layer.dims[1];
    u32[2] = layer.dims[2];
    u32[3] = flags;
    // 0x10: cellDt
    f32[4] = layer.cellM[0];
    f32[5] = layer.cellM[1];
    f32[6] = layer.cellM[2];
    f32[7] = this._fixedDtSeconds;
    // 0x20: gridMinGround
    f32[8] = gridMinEnu[0];
    f32[9] = gridMinEnu[1];
    f32[10] = gridMinEnu[2];
    f32[11] = config.groundOffsetM;
    // 0x30: parentWind
    f32[12] = parentWindEnu[0];
    f32[13] = parentWindEnu[1];
    f32[14] = parentWindEnu[2];
    f32[15] = 1.0;
    // 0x40: eastMaxSpd
    f32[16] = basis.east[0];
    f32[17] = basis.east[1];
    f32[18] = basis.east[2];
    f32[19] = DEFAULT_MAX_SPEED_MPS;
    // 0x50: northAbl
    f32[20] = basis.north[0];
    f32[21] = basis.north[1];
    f32[22] = basis.north[2];
    f32[23] = config.customWind.ablPowerAlpha;
    // 0x60: upRefH
    f32[24] = basis.up[0];
    f32[25] = basis.up[1];
    f32[26] = basis.up[2];
    f32[27] = config.customWind.referenceHeightM;
    // 0x70: l1MinSplit
    f32[28] = outerMinEnu[0];
    f32[29] = outerMinEnu[1];
    f32[30] = outerMinEnu[2];
    f32[31] = CLIPMAP_ATLAS_SPLIT_NZ0;
    // 0x80: l1InvTotal
    f32[32] = 1.0 / CLIPMAP_L1_EXTENT_M[0];
    f32[33] = 1.0 / CLIPMAP_L1_EXTENT_M[1];
    f32[34] = 1.0 / CLIPMAP_L1_EXTENT_M[2];
    f32[35] = CLIPMAP_ATLAS_TOTAL_NZ;
    // 0x90..0xB0: localVortex
    f32[36] = vor.centerEnuM[0];
    f32[37] = vor.centerEnuM[1];
    f32[38] = vor.centerEnuM[2];
    f32[39] = vor.coreRadiusM;
    f32[40] = vor.peakTangentialMps;
    f32[41] = vor.outerRadiusM;
    f32[42] = vor.ceilingHeightM;
    f32[43] = vor.inflowMps;
    f32[44] = vor.updraftMps;
    f32[45] = vor.spinSign;
    f32[46] = Math.min(0.35, this._fixedDtSeconds * 6.0);
    f32[47] = 0.0;

    this._backend.device.queue.writeBuffer(layer.advectUbo, 0, this._advectRaw);
  }

  private _writePublishUbo(layer: ClipmapLayerGpu, basis: WindTangentBasis): void {
    this._pubU32[0] = layer.dims[0];
    this._pubU32[1] = layer.dims[1];
    this._pubU32[2] = layer.dims[2];
    this._pubU32[3] = layer.zAtlasOffset;
    this._pubF32[4] = basis.east[0];
    this._pubF32[5] = basis.east[1];
    this._pubF32[6] = basis.east[2];
    this._pubF32[7] = 0;
    this._pubF32[8] = basis.north[0];
    this._pubF32[9] = basis.north[1];
    this._pubF32[10] = basis.north[2];
    this._pubF32[11] = 0;
    this._pubF32[12] = basis.up[0];
    this._pubF32[13] = basis.up[1];
    this._pubF32[14] = basis.up[2];
    this._pubF32[15] = 0;
    this._backend.device.queue.writeBuffer(layer.publishUbo, 0, this._pubRaw);
  }

  private _uploadLayerObstacles(layer: ClipmapLayerGpu, rast: RasterizedObstacles3D): void {
    const queue = this._backend.device.queue;
    for (let i = 0; i < layer.mgLevels.length; i++) {
      const solid = rast.solidPyramid[i]!;
      queue.writeBuffer(layer.mgLevels[i]!.solid, 0, solid.buffer, solid.byteOffset, solid.byteLength);
    }
  }

  private _releaseLayer(layer: ClipmapLayerGpu | undefined): void {
    if (layer === undefined) {
      return;
    }
    this._backend.releaseBufferResource(layer.advectUbo);
    this._backend.releaseBufferResource(layer.divProjUbo);
    this._backend.releaseBufferResource(layer.publishUbo);
    this._backend.releaseBufferResource(layer.uBufs[0]);
    this._backend.releaseBufferResource(layer.uBufs[1]);
    this._backend.releaseBufferResource(layer.vBufs[0]);
    this._backend.releaseBufferResource(layer.vBufs[1]);
    this._backend.releaseBufferResource(layer.wBufs[0]);
    this._backend.releaseBufferResource(layer.wBufs[1]);
    for (const lvl of layer.mgLevels) {
      this._backend.releaseBufferResource(lvl.phi);
      this._backend.releaseBufferResource(lvl.rhs);
      this._backend.releaseBufferResource(lvl.solid);
      this._backend.releaseBufferResource(lvl.redUbo);
      this._backend.releaseBufferResource(lvl.blackUbo);
      if (lvl.transferUbo !== undefined) {
        this._backend.releaseBufferResource(lvl.transferUbo);
      }
    }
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
    const [advMod, divMod, smoothMod, transferMod, pubMod] = await Promise.all([
      this._compileModule('Clipmap3D.advect', clipmap3DAdvectWgsl),
      this._compileModule('Clipmap3D.divProj', clipmap3DDivProjWgsl),
      this._compileModule('Clipmap3D.smooth', clipmap3DSmoothWgsl),
      this._compileModule('Clipmap3D.transfer', clipmap3DTransferWgsl),
      this._compileModule('Clipmap3D.publish', clipmap3DPublishWgsl),
    ]);
    if (this._destroyed) {
      return;
    }

    const advBgl0 = device.createBindGroupLayout({
      label: 'Clipmap3D.advect.bgl0',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 7, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const advBgl1 = device.createBindGroupLayout({
      label: 'Clipmap3D.advect.bgl1',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, sampler: { type: 'filtering' } },
        {
          binding: 1,
          visibility: GPUShaderStage.COMPUTE,
          texture: { sampleType: 'float', viewDimension: '3d' },
        },
      ],
    });
    const divProjBgl = device.createBindGroupLayout({
      label: 'Clipmap3D.divProj.bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 4, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 5, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        { binding: 6, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const smoothBgl = device.createBindGroupLayout({
      label: 'Clipmap3D.smooth.bgl',
      entries: [
        { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform' } },
        { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
      ],
    });
    const transferBgl = device.createBindGroupLayout({
      label: 'Clipmap3D.transfer.bgl',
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
      label: 'Clipmap3D.publish.bgl',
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

    const advPl = device.createPipelineLayout({ bindGroupLayouts: [advBgl0, advBgl1] });
    const divProjPl = device.createPipelineLayout({ bindGroupLayouts: [divProjBgl] });
    const smoothPl = device.createPipelineLayout({ bindGroupLayouts: [smoothBgl] });
    const transferPl = device.createPipelineLayout({ bindGroupLayouts: [transferBgl] });
    const pubPl = device.createPipelineLayout({ bindGroupLayouts: [pubBgl] });

    const [advU, advV, advW, divP, projU, projV, projW, smoothP, restrictP, prolongP, pubP] =
      await Promise.all([
        device.createComputePipelineAsync({
          layout: advPl,
          compute: { module: advMod, entryPoint: 'advectU3D' },
        }),
        device.createComputePipelineAsync({
          layout: advPl,
          compute: { module: advMod, entryPoint: 'advectV3D' },
        }),
        device.createComputePipelineAsync({
          layout: advPl,
          compute: { module: advMod, entryPoint: 'advectW3D' },
        }),
        device.createComputePipelineAsync({
          layout: divProjPl,
          compute: { module: divMod, entryPoint: 'computeDivergence3D' },
        }),
        device.createComputePipelineAsync({
          layout: divProjPl,
          compute: { module: divMod, entryPoint: 'projectU3D' },
        }),
        device.createComputePipelineAsync({
          layout: divProjPl,
          compute: { module: divMod, entryPoint: 'projectV3D' },
        }),
        device.createComputePipelineAsync({
          layout: divProjPl,
          compute: { module: divMod, entryPoint: 'projectW3D' },
        }),
        device.createComputePipelineAsync({
          layout: smoothPl,
          compute: { module: smoothMod, entryPoint: 'mgSmoothRB3D' },
        }),
        device.createComputePipelineAsync({
          layout: transferPl,
          compute: { module: transferMod, entryPoint: 'mgRestrict3D' },
        }),
        device.createComputePipelineAsync({
          layout: transferPl,
          compute: { module: transferMod, entryPoint: 'mgProlongAdd3D' },
        }),
        device.createComputePipelineAsync({
          layout: pubPl,
          compute: { module: pubMod, entryPoint: 'publishAtlas3D' },
        }),
      ]);

    if (this._destroyed) {
      return;
    }
    this._advectUPipeline = advU;
    this._advectVPipeline = advV;
    this._advectWPipeline = advW;
    this._divPipeline = divP;
    this._projUPipeline = projU;
    this._projVPipeline = projV;
    this._projWPipeline = projW;
    this._smoothPipeline = smoothP;
    this._restrictPipeline = restrictP;
    this._prolongPipeline = prolongP;
    this._publishPipeline = pubP;

    // 3-slot 64x64x128 RGBA16F Z-Atlas textures + boundary reader sampler
    const atlasUsage =
      GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST;
    const t0 = this._backend.createTextureResource({
      label: 'Clipmap3D.atlas0',
      dimension: '3d',
      size: { width: 64, height: 64, depthOrArrayLayers: CLIPMAP_ATLAS_TOTAL_NZ },
      format: 'rgba16float',
      usage: atlasUsage,
    });
    const t1 = this._backend.createTextureResource({
      label: 'Clipmap3D.atlas1',
      dimension: '3d',
      size: { width: 64, height: 64, depthOrArrayLayers: CLIPMAP_ATLAS_TOTAL_NZ },
      format: 'rgba16float',
      usage: atlasUsage,
    });
    const t2 = this._backend.createTextureResource({
      label: 'Clipmap3D.atlas2',
      dimension: '3d',
      size: { width: 64, height: 64, depthOrArrayLayers: CLIPMAP_ATLAS_TOTAL_NZ },
      format: 'rgba16float',
      usage: atlasUsage,
    });
    this._atlasTextures = [t0, t1, t2];
    this._atlasViews = [
      this._backend.createTextureView(t0, { dimension: '3d' }),
      this._backend.createTextureView(t1, { dimension: '3d' }),
      this._backend.createTextureView(t2, { dimension: '3d' }),
    ];
    this._l1Sampler = this._backend.createSamplerResource({
      label: 'Clipmap3D.l1BoundarySampler',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
    });
    this._atlasReadBgs = [
      device.createBindGroup({
        label: 'Clipmap3D.atlasRead0',
        layout: advBgl1,
        entries: [
          { binding: 0, resource: this._l1Sampler },
          { binding: 1, resource: this._atlasViews[0] },
        ],
      }),
      device.createBindGroup({
        label: 'Clipmap3D.atlasRead1',
        layout: advBgl1,
        entries: [
          { binding: 0, resource: this._l1Sampler },
          { binding: 1, resource: this._atlasViews[1] },
        ],
      }),
      device.createBindGroup({
        label: 'Clipmap3D.atlasRead2',
        layout: advBgl1,
        entries: [
          { binding: 0, resource: this._l1Sampler },
          { binding: 1, resource: this._atlasViews[2] },
        ],
      }),
    ];

    this._l1 = this._createLayerGpu(
      'L1',
      CLIPMAP_L1_DIMS,
      CLIPMAP_L1_CELL_M,
      CLIPMAP_ATLAS_SPLIT_NZ0,
      advBgl0,
      divProjBgl,
      smoothBgl,
      transferBgl,
      pubBgl
    );
    this._l0 = this._createLayerGpu(
      'L0',
      CLIPMAP_L0_DIMS,
      CLIPMAP_L0_CELL_M,
      0,
      advBgl0,
      divProjBgl,
      smoothBgl,
      transferBgl,
      pubBgl
    );
    this._ready = true;
  }

  private _createLayerGpu(
    name: string,
    dims: readonly [number, number, number],
    cellM: readonly [number, number, number],
    zAtlasOffset: number,
    advBgl0: GPUBindGroupLayout,
    divProjBgl: GPUBindGroupLayout,
    smoothBgl: GPUBindGroupLayout,
    transferBgl: GPUBindGroupLayout,
    pubBgl: GPUBindGroupLayout
  ): ClipmapLayerGpu {
    const device = this._backend.device;
    const [nx, ny, nz] = dims;
    const [hx, hy, hz] = cellM;
    const storageUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    const uboUsage = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST;

    const advectUbo = this._backend.createBufferResource({
      label: `Clipmap3D.${name}.advUbo`,
      size: ADVECT_UBO_BYTES,
      usage: uboUsage,
    });
    const divProjUbo = this._backend.createBufferResource({
      label: `Clipmap3D.${name}.divProjUbo`,
      size: DIVPROJ_UBO_BYTES,
      usage: uboUsage,
    });
    const dpRaw = new ArrayBuffer(DIVPROJ_UBO_BYTES);
    const dpU32 = new Uint32Array(dpRaw);
    const dpF32 = new Float32Array(dpRaw);
    dpU32[0] = nx;
    dpU32[1] = ny;
    dpU32[2] = nz;
    dpU32[3] = 0;
    dpF32[4] = 1.0 / hx;
    dpF32[5] = 1.0 / hy;
    dpF32[6] = 1.0 / hz;
    dpF32[7] = DEFAULT_MAX_SPEED_MPS;
    device.queue.writeBuffer(divProjUbo, 0, dpRaw);

    const publishUbo = this._backend.createBufferResource({
      label: `Clipmap3D.${name}.pubUbo`,
      size: PUBLISH_UBO_BYTES,
      usage: uboUsage,
    });

    const uBytes = (nx + 1) * ny * nz * 4;
    const vBytes = nx * (ny + 1) * nz * 4;
    const wBytes = nx * ny * (nz + 1) * 4;
    const uBufs: [GPUBuffer, GPUBuffer] = [
      this._backend.createBufferResource({
        label: `Clipmap3D.${name}.u0`,
        size: uBytes,
        usage: storageUsage,
      }),
      this._backend.createBufferResource({
        label: `Clipmap3D.${name}.u1`,
        size: uBytes,
        usage: storageUsage,
      }),
    ];
    const vBufs: [GPUBuffer, GPUBuffer] = [
      this._backend.createBufferResource({
        label: `Clipmap3D.${name}.v0`,
        size: vBytes,
        usage: storageUsage,
      }),
      this._backend.createBufferResource({
        label: `Clipmap3D.${name}.v1`,
        size: vBytes,
        usage: storageUsage,
      }),
    ];
    const wBufs: [GPUBuffer, GPUBuffer] = [
      this._backend.createBufferResource({
        label: `Clipmap3D.${name}.w0`,
        size: wBytes,
        usage: storageUsage,
      }),
      this._backend.createBufferResource({
        label: `Clipmap3D.${name}.w1`,
        size: wBytes,
        usage: storageUsage,
      }),
    ];

    // 5-level weighted anisotropic Multigrid hierarchy
    const smRaw = new ArrayBuffer(SMOOTH_UBO_BYTES);
    const smU32 = new Uint32Array(smRaw);
    const smF32 = new Float32Array(smRaw);
    const mgLevels: MgLevel3DGpu[] = [];

    for (let lvl = 0; lvl < 5; lvl++) {
      const lnx = nx >> lvl;
      const lny = ny >> lvl;
      const lnz = nz >> lvl;
      const scale = 1 << lvl;
      const lhx = hx * scale;
      const lhy = hy * scale;
      const lhz = hz * scale;
      const cellBytes = lnx * lny * lnz * 4;

      const phi = this._backend.createBufferResource({
        label: `Clipmap3D.${name}.mg${lvl}.phi`,
        size: cellBytes,
        usage: storageUsage,
      });
      const rhs = this._backend.createBufferResource({
        label: `Clipmap3D.${name}.mg${lvl}.rhs`,
        size: cellBytes,
        usage: storageUsage,
      });
      const solid = this._backend.createBufferResource({
        label: `Clipmap3D.${name}.mg${lvl}.solid`,
        size: cellBytes,
        usage: storageUsage,
      });
      const redUbo = this._backend.createBufferResource({
        label: `Clipmap3D.${name}.mg${lvl}.redUbo`,
        size: SMOOTH_UBO_BYTES,
        usage: uboUsage,
      });
      const blackUbo = this._backend.createBufferResource({
        label: `Clipmap3D.${name}.mg${lvl}.blackUbo`,
        size: SMOOTH_UBO_BYTES,
        usage: uboUsage,
      });

      smU32[0] = lnx;
      smU32[1] = lny;
      smU32[2] = lnz;
      smF32[4] = 1.0 / (lhx * lhx);
      smF32[5] = 1.0 / (lhy * lhy);
      smF32[6] = 1.0 / (lhz * lhz);
      smF32[7] = this._sorOmega;

      smU32[3] = 0;
      device.queue.writeBuffer(redUbo, 0, smRaw);
      smU32[3] = 1;
      device.queue.writeBuffer(blackUbo, 0, smRaw);

      const smoothRedBg = device.createBindGroup({
        label: `Clipmap3D.${name}.mg${lvl}.smoothRed`,
        layout: smoothBgl,
        entries: [
          { binding: 0, resource: { buffer: redUbo } },
          { binding: 1, resource: { buffer: rhs } },
          { binding: 2, resource: { buffer: solid } },
          { binding: 3, resource: { buffer: phi } },
        ],
      });
      const smoothBlackBg = device.createBindGroup({
        label: `Clipmap3D.${name}.mg${lvl}.smoothBlack`,
        layout: smoothBgl,
        entries: [
          { binding: 0, resource: { buffer: blackUbo } },
          { binding: 1, resource: { buffer: rhs } },
          { binding: 2, resource: { buffer: solid } },
          { binding: 3, resource: { buffer: phi } },
        ],
      });

      mgLevels.push({
        nx: lnx,
        ny: lny,
        nz: lnz,
        phi,
        rhs,
        solid,
        redUbo,
        blackUbo,
        smoothRedBg,
        smoothBlackBg,
      });
    }

    const trRaw = new ArrayBuffer(TRANSFER_UBO_BYTES);
    const trU32 = new Uint32Array(trRaw);
    const trF32 = new Float32Array(trRaw);
    for (let lvl = 0; lvl < 4; lvl++) {
      const fine = mgLevels[lvl]!;
      const coarse = mgLevels[lvl + 1]!;
      const scale = 1 << lvl;
      const fhx = hx * scale;
      const fhy = hy * scale;
      const fhz = hz * scale;
      const transferUbo = this._backend.createBufferResource({
        label: `Clipmap3D.${name}.mg${lvl}.transferUbo`,
        size: TRANSFER_UBO_BYTES,
        usage: uboUsage,
      });
      trU32[0] = fine.nx;
      trU32[1] = fine.ny;
      trU32[2] = fine.nz;
      trU32[3] = 0;
      trU32[4] = coarse.nx;
      trU32[5] = coarse.ny;
      trU32[6] = coarse.nz;
      trU32[7] = 0;
      trF32[8] = 1.0 / (fhx * fhx);
      trF32[9] = 1.0 / (fhy * fhy);
      trF32[10] = 1.0 / (fhz * fhz);
      trF32[11] = 0;
      device.queue.writeBuffer(transferUbo, 0, trRaw);

      const transferBg = device.createBindGroup({
        label: `Clipmap3D.${name}.mg${lvl}.transferBg`,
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
      mgLevels[lvl] = { ...fine, transferUbo, transferBg };
    }

    const lvl0 = mgLevels[0]!;
    const advectBgs: [GPUBindGroup, GPUBindGroup] = [
      device.createBindGroup({
        label: `Clipmap3D.${name}.advBg0`,
        layout: advBgl0,
        entries: [
          { binding: 0, resource: { buffer: advectUbo } },
          { binding: 1, resource: { buffer: uBufs[0] } },
          { binding: 2, resource: { buffer: vBufs[0] } },
          { binding: 3, resource: { buffer: wBufs[0] } },
          { binding: 4, resource: { buffer: lvl0.solid } },
          { binding: 5, resource: { buffer: uBufs[1] } },
          { binding: 6, resource: { buffer: vBufs[1] } },
          { binding: 7, resource: { buffer: wBufs[1] } },
        ],
      }),
      device.createBindGroup({
        label: `Clipmap3D.${name}.advBg1`,
        layout: advBgl0,
        entries: [
          { binding: 0, resource: { buffer: advectUbo } },
          { binding: 1, resource: { buffer: uBufs[1] } },
          { binding: 2, resource: { buffer: vBufs[1] } },
          { binding: 3, resource: { buffer: wBufs[1] } },
          { binding: 4, resource: { buffer: lvl0.solid } },
          { binding: 5, resource: { buffer: uBufs[0] } },
          { binding: 6, resource: { buffer: vBufs[0] } },
          { binding: 7, resource: { buffer: wBufs[0] } },
        ],
      }),
    ];

    const divProjBgs: [GPUBindGroup, GPUBindGroup] = [
      device.createBindGroup({
        label: `Clipmap3D.${name}.divProjBg0`,
        layout: divProjBgl,
        entries: [
          { binding: 0, resource: { buffer: divProjUbo } },
          { binding: 1, resource: { buffer: uBufs[0] } },
          { binding: 2, resource: { buffer: vBufs[0] } },
          { binding: 3, resource: { buffer: wBufs[0] } },
          { binding: 4, resource: { buffer: lvl0.solid } },
          { binding: 5, resource: { buffer: lvl0.rhs } },
          { binding: 6, resource: { buffer: lvl0.phi } },
        ],
      }),
      device.createBindGroup({
        label: `Clipmap3D.${name}.divProjBg1`,
        layout: divProjBgl,
        entries: [
          { binding: 0, resource: { buffer: divProjUbo } },
          { binding: 1, resource: { buffer: uBufs[1] } },
          { binding: 2, resource: { buffer: vBufs[1] } },
          { binding: 3, resource: { buffer: wBufs[1] } },
          { binding: 4, resource: { buffer: lvl0.solid } },
          { binding: 5, resource: { buffer: lvl0.rhs } },
          { binding: 6, resource: { buffer: lvl0.phi } },
        ],
      }),
    ];

    const makePubSlotBgs = (pingIdx: 0 | 1): [GPUBindGroup, GPUBindGroup, GPUBindGroup] => [
      device.createBindGroup({
        label: `Clipmap3D.${name}.pubBg.p${pingIdx}.s0`,
        layout: pubBgl,
        entries: [
          { binding: 0, resource: { buffer: publishUbo } },
          { binding: 1, resource: { buffer: uBufs[pingIdx] } },
          { binding: 2, resource: { buffer: vBufs[pingIdx] } },
          { binding: 3, resource: { buffer: wBufs[pingIdx] } },
          { binding: 4, resource: { buffer: lvl0.solid } },
          { binding: 5, resource: this._atlasViews![0] },
        ],
      }),
      device.createBindGroup({
        label: `Clipmap3D.${name}.pubBg.p${pingIdx}.s1`,
        layout: pubBgl,
        entries: [
          { binding: 0, resource: { buffer: publishUbo } },
          { binding: 1, resource: { buffer: uBufs[pingIdx] } },
          { binding: 2, resource: { buffer: vBufs[pingIdx] } },
          { binding: 3, resource: { buffer: wBufs[pingIdx] } },
          { binding: 4, resource: { buffer: lvl0.solid } },
          { binding: 5, resource: this._atlasViews![1] },
        ],
      }),
      device.createBindGroup({
        label: `Clipmap3D.${name}.pubBg.p${pingIdx}.s2`,
        layout: pubBgl,
        entries: [
          { binding: 0, resource: { buffer: publishUbo } },
          { binding: 1, resource: { buffer: uBufs[pingIdx] } },
          { binding: 2, resource: { buffer: vBufs[pingIdx] } },
          { binding: 3, resource: { buffer: wBufs[pingIdx] } },
          { binding: 4, resource: { buffer: lvl0.solid } },
          { binding: 5, resource: this._atlasViews![2] },
        ],
      }),
    ];

    return {
      name,
      dims,
      cellM,
      zAtlasOffset,
      advectUbo,
      divProjUbo,
      publishUbo,
      uBufs,
      vBufs,
      wBufs,
      mgLevels,
      advectBgs,
      divProjBgs,
      publishBgs: [makePubSlotBgs(0), makePubSlotBgs(1)],
      ping: 0,
    };
  }
}
