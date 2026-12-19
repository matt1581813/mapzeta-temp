import type { UnifiedCloudSettings } from '../../../../../shared/volume/UnifiedClouds.js';
import type { UnifiedCloudFrameCamera, UnifiedCloudFrameLight } from '../core/CloudFrameStatePacker.js';
import {
  createInitialGnomonicFrame,
  spherePositionToGnomonic,
  transportGnomonicFrame,
  type GnomonicPoint,
  type GnomonicTangentFrame,
  type Vec3Tuple,
} from '../geometry/CloudClipmapGeometry.js';
import {
  LOW3D_ANCHOR_STEP_METRES,
  LOW3D_BAKE_PARAM_SLOTS,
  LOW3D_BRICK_BUFFER_BYTES,
  LOW3D_BRICK_DIM,
  LOW3D_DEFAULT_SEED_SALT,
  LOW3D_ENV_LAYERS,
  LOW3D_ENV_XY,
  LOW3D_FIELD_XY,
  LOW3D_FIELD_Z,
  LOW3D_FLAG_LOW_TIER,
  LOW3D_FLAG_SCENE_DEPTH,
  LOW3D_LEVEL_COUNT,
  LOW3D_LEVELS,
  LOW3D_LIGHT_XY,
  LOW3D_LIGHT_Z,
  LOW3D_PARAMS_BYTES,
  LOW3D_PARAMS_SLOT_STRIDE,
  LOW3D_PLUME_BUFFER_BYTES,
  LOW3D_PLUME_COUNTS_BYTES,
  LOW3D_PLUME_TILE_XY,
  LOW3D_REANCHOR_METRES,
  LOW3D_SIGMA_CAP_NORM,
  LOW3D_SIGMA_MAX,
  LOW3D_SKY_AMB_BYTES,
  computeLow3DActiveAltitudeWindow,
  computeLow3DLevelPlacement,
  createLow3DParamsViews,
  packLow3DParams,
  resolveLow3DRegimeParams,
  type Low3DDebugMode,
  type Low3DDebugOptions,
  type Low3DLevelPlacement,
  type Low3DParamsInput,
  type Low3DRegimeParams,
} from '../lowCloud/LowCloudContracts.js';
import type { CloudVolumeCacheTracker } from './CloudVolumeCache.js';

/** Bind group layouts of the six `low3d` compute entry points (`@group(1)`; `@group(0)` is the shared layout). */
export interface LowCloudVolumeCacheLayouts {
  readonly envBakeLayout: GPUBindGroupLayout;
  readonly plumeBakeLayout: GPUBindGroupLayout;
  readonly fieldBakeLayout: GPUBindGroupLayout;
  readonly brickReduceLayout: GPUBindGroupLayout;
  /** Shared by `ucLow3dSkyReduceMain` and `ucLow3dLightBakeMain`. */
  readonly lightBakeLayout: GPUBindGroupLayout;
}

/** Compiled `low3d` compute pipelines. */
export interface LowCloudVolumeCachePipelines {
  readonly envBakePipeline: GPUComputePipeline;
  readonly plumeBakePipeline: GPUComputePipeline;
  readonly fieldBakePipeline: GPUComputePipeline;
  readonly brickReducePipeline: GPUComputePipeline;
  readonly skyReducePipeline: GPUComputePipeline;
  readonly lightBakePipeline: GPUComputePipeline;
}

/** Borrowed atmosphere LUT views (owned by the renderer, never released here). */
export interface LowCloudVolumeCacheInputs {
  readonly skyViewView: GPUTextureView;
  readonly transmittanceView: GPUTextureView;
  readonly atmoSmallLutView: GPUTextureView;
}

/** Resources bound by the `low3d` march (`@group(1)` bindings 0, 1, 3, 4, 5). Owned by the cache. */
export interface LowCloudMarchResources {
  readonly paramsBuffer: GPUBuffer;
  readonly brickBuffer: GPUBuffer;
  readonly skyAmbBuffer: GPUBuffer;
  readonly fieldView: GPUTextureView;
  readonly lightView: GPUTextureView;
}

/** Per-frame inputs of {@link LowCloudVolumeCache.encodeUpdate}. */
export interface LowCloudUpdateArgs {
  readonly encoder: GPUCommandEncoder;
  readonly sharedGroup: GPUBindGroup;
  readonly pipelines: LowCloudVolumeCachePipelines;
  readonly camera: UnifiedCloudFrameCamera;
  readonly light: UnifiedCloudFrameLight;
  readonly settings: UnifiedCloudSettings;
  readonly timestampMs: number;
  /** Radius (metres) of the mapped sphere used by the anchor frame. */
  readonly bottomRadiusMetres: number;
  readonly hasSceneDepth: boolean;
  readonly debug: Low3DDebugOptions;
  /** Optional timestamp slot: writes indices 14/15 and sets mask bit 7 (cache update). */
  readonly tsSlot?: { readonly querySet: GPUQuerySet; mask: number } | undefined;
}

interface BakeGroups {
  readonly env: GPUBindGroup;
  readonly plume: GPUBindGroup;
  readonly field: GPUBindGroup;
  readonly brick: GPUBindGroup;
  readonly light: GPUBindGroup;
}

interface BakeDispatch {
  readonly pipeline: GPUComputePipeline;
  readonly group: GPUBindGroup;
  readonly slot: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

interface BakePass {
  readonly label: string;
  readonly clearCountsLevel?: number;
  readonly dispatches: readonly BakeDispatch[];
}

/** Light re-bake threshold: cos(0.4 deg). */
const LIGHT_REBAKE_COS = Math.cos((0.4 * Math.PI) / 180);
/** Level re-center threshold (2 bricks = 12.5% half-span; keeps wrapped light texels strictly outside 0.85 blend start). */
const LEVEL_RECENTER_FRACTION = 0.125;
/** Advection re-bake threshold in level voxels. */
const ADVECTION_REBAKE_VOXELS = 8;
/** Largest simulation step integrated into the airmass advection (seconds). */
const MAX_ADVECTION_DT_SEC = 0.25;
/** Bound on consecutive re-anchor steps per frame (covers long teleports within the hemisphere). */
const MAX_REANCHOR_ITERATIONS = 4;
/** Incremental light-cache refresh stripe height in texels (128 / 32 = 4 frames per level). */
const LIGHT_STRIPE_ROWS = 32;

function quant(v: number, scale: number): number {
  return Math.round(v * scale);
}

function dot3(a: Vec3Tuple, b: Vec3Tuple): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

/**
 * Single-ring toroidal GPU cache of the `low3d` procedural low-cloud field.
 *
 * Owns (and releases in {@link destroy}) the 256^3 `rgba8unorm` field, the 128^3 `rgba16float` light cache,
 * the 256^2 x 4 meteorology array, brick/plume/sky-ambient storage buffers, a 24-slot dynamic-offset bake
 * uniform ring (each compute dispatch in a frame owns a distinct slot because `queue.writeBuffer` lands
 * before the command buffer executes), and the march uniform.
 *
 * Coordinate model: all levels share one Rodrigues-transported anchor tangent frame that re-centers in exact
 * `LOW3D_ANCHOR_STEP_METRES` quanta once the observer drifts beyond `LOW3D_REANCHOR_METRES`. The airmass
 * coordinate `amPos = (gx, gy) + airmassShift` accumulates anchor steps plus Float64 wind advection, so the
 * plume population is world/airmass-locked across re-anchoring. Each level records the airmass shift it was
 * baked with; the march (and cross-level light bakes) receive level centers displaced by
 * `referenceShift - bakedShift[level]`, which advects the cached field continuously between re-bakes.
 */
export class LowCloudVolumeCache {
  private readonly _fieldTex: GPUTexture;
  private readonly _lightTex: GPUTexture;
  private readonly _envTex: GPUTexture;
  private readonly _fieldView: GPUTextureView;
  private readonly _lightView: GPUTextureView;
  private readonly _envView: GPUTextureView;
  private readonly _brickBuf: GPUBuffer;
  private readonly _plumeCountsBuf: GPUBuffer;
  private readonly _plumeBuf: GPUBuffer;
  private readonly _skyAmbBuf: GPUBuffer;
  private readonly _bakeParamsBuf: GPUBuffer;
  private readonly _marchParamsBuf: GPUBuffer;
  private readonly _bakeViews = createLow3DParamsViews(LOW3D_BAKE_PARAM_SLOTS, LOW3D_PARAMS_SLOT_STRIDE);
  private readonly _marchViews = createLow3DParamsViews(1);
  private readonly _levelPlacement: (Low3DLevelPlacement | undefined)[] = [
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  private readonly _bakedShiftX = new Float64Array(LOW3D_LEVEL_COUNT);
  private readonly _bakedShiftY = new Float64Array(LOW3D_LEVEL_COUNT);
  private readonly _lightStripeNext = new Int32Array(LOW3D_LEVEL_COUNT).fill(LOW3D_LIGHT_XY);
  private readonly _relativeLevels: Low3DLevelPlacement[] = [];

  private _groups: BakeGroups | undefined;
  private _frame: GnomonicTangentFrame | undefined;
  private _anchorStepX = 0;
  private _anchorStepY = 0;
  private _windAdvectX = 0;
  private _windAdvectY = 0;
  private _lastTimestampMs: number | undefined;
  private _bakedLightDir: Vec3Tuple | undefined;
  private _lastSettingsSig = '';
  private _needsFullRebuild = true;
  private _destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly tracker: CloudVolumeCacheTracker
  ) {
    const storageTex = GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING;
    this._fieldTex = tracker.trackTexture({
      label: 'ucLow3dFieldTex',
      size: [LOW3D_FIELD_XY, LOW3D_FIELD_XY, LOW3D_FIELD_Z],
      dimension: '3d',
      format: 'rgba8unorm',
      usage: storageTex,
    });
    this._lightTex = tracker.trackTexture({
      label: 'ucLow3dLightTex',
      size: [LOW3D_LIGHT_XY, LOW3D_LIGHT_XY, LOW3D_LIGHT_Z],
      dimension: '3d',
      format: 'rgba16float',
      usage: storageTex,
    });
    this._envTex = tracker.trackTexture({
      label: 'ucLow3dEnvTex',
      size: [LOW3D_ENV_XY, LOW3D_ENV_XY, LOW3D_ENV_LAYERS],
      dimension: '2d',
      format: 'rgba16float',
      usage: storageTex,
    });
    this._fieldView = this._fieldTex.createView({ dimension: '3d' });
    this._lightView = this._lightTex.createView({ dimension: '3d' });
    this._envView = this._envTex.createView({ dimension: '2d-array' });
    this._brickBuf = tracker.trackBuffer({
      label: 'ucLow3dBricks',
      size: LOW3D_BRICK_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE,
    });
    this._plumeCountsBuf = tracker.trackBuffer({
      label: 'ucLow3dPlumeCounts',
      size: LOW3D_PLUME_COUNTS_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this._plumeBuf = tracker.trackBuffer({
      label: 'ucLow3dPlumes',
      size: LOW3D_PLUME_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE,
    });
    this._skyAmbBuf = tracker.trackBuffer({
      label: 'ucLow3dSkyAmb',
      size: LOW3D_SKY_AMB_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this._bakeParamsBuf = tracker.trackBuffer({
      label: 'ucLow3dBakeParams',
      size: LOW3D_BAKE_PARAM_SLOTS * LOW3D_PARAMS_SLOT_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._marchParamsBuf = tracker.trackBuffer({
      label: 'ucLow3dMarchParams',
      size: LOW3D_PARAMS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  /**
   * Create the bake bind groups. Must be called once before {@link encodeUpdate}; the input views are
   * borrowed for the lifetime of the cache.
   */
  configure(layouts: LowCloudVolumeCacheLayouts, inputs: LowCloudVolumeCacheInputs): void {
    const dev = this.device;
    const params: GPUBufferBinding = { buffer: this._bakeParamsBuf, size: LOW3D_PARAMS_BYTES };
    this._groups = {
      env: dev.createBindGroup({
        label: 'ucLow3dEnvBakeGroup',
        layout: layouts.envBakeLayout,
        entries: [
          { binding: 0, resource: params },
          { binding: 1, resource: this._envView },
        ],
      }),
      plume: dev.createBindGroup({
        label: 'ucLow3dPlumeBakeGroup',
        layout: layouts.plumeBakeLayout,
        entries: [
          { binding: 0, resource: params },
          { binding: 1, resource: this._envView },
          { binding: 2, resource: { buffer: this._plumeCountsBuf } },
          { binding: 3, resource: { buffer: this._plumeBuf } },
        ],
      }),
      field: dev.createBindGroup({
        label: 'ucLow3dFieldBakeGroup',
        layout: layouts.fieldBakeLayout,
        entries: [
          { binding: 0, resource: params },
          { binding: 1, resource: this._envView },
          { binding: 2, resource: { buffer: this._plumeCountsBuf } },
          { binding: 3, resource: { buffer: this._plumeBuf } },
          { binding: 4, resource: this._fieldView },
        ],
      }),
      brick: dev.createBindGroup({
        label: 'ucLow3dBrickReduceGroup',
        layout: layouts.brickReduceLayout,
        entries: [
          { binding: 0, resource: params },
          { binding: 1, resource: this._fieldView },
          { binding: 2, resource: { buffer: this._brickBuf } },
        ],
      }),
      light: dev.createBindGroup({
        label: 'ucLow3dLightBakeGroup',
        layout: layouts.lightBakeLayout,
        entries: [
          { binding: 0, resource: params },
          { binding: 1, resource: this._fieldView },
          { binding: 2, resource: { buffer: this._brickBuf } },
          { binding: 3, resource: inputs.skyViewView },
          { binding: 4, resource: inputs.transmittanceView },
          { binding: 5, resource: inputs.atmoSmallLutView },
          { binding: 6, resource: this._lightView },
          { binding: 7, resource: { buffer: this._skyAmbBuf } },
        ],
      }),
    };
    this._needsFullRebuild = true;
  }

  /** Resources consumed by the `low3d` march bind group. */
  get marchResources(): LowCloudMarchResources {
    return {
      paramsBuffer: this._marchParamsBuf,
      brickBuffer: this._brickBuf,
      skyAmbBuffer: this._skyAmbBuf,
      fieldView: this._fieldView,
      lightView: this._lightView,
    };
  }

  /** Force a synchronous full rebuild of all levels on the next {@link encodeUpdate}. */
  invalidateAll(): void {
    this._needsFullRebuild = true;
  }

  /**
   * Encode all required bake dispatches for this frame and upload the march uniform.
   *
   * Full rebuilds (first frame, camera cut, settings change, re-anchor) bake all four levels in this frame so
   * the very first presented frame is populated. Otherwise at most one level is re-baked per frame (finest
   * level first) when it must re-center or its accumulated advection exceeds `8 * voxelXY`; the light cache
   * is re-baked whenever a level changed or the dominant light rotated by more than 0.4 deg. The sky-ambient
   * reduction runs every frame after the sky-view LUT update so it never lags the atmosphere.
   *
   * @returns Whether any compute work was encoded.
   */
  encodeUpdate(args: LowCloudUpdateArgs): boolean {
    const groups = this._groups;
    if (this._destroyed || groups === undefined) {
      return false;
    }
    const { camera, light, settings } = args;
    const dtSec =
      this._lastTimestampMs === undefined
        ? 0
        : Math.min(MAX_ADVECTION_DT_SEC, Math.max(0, (args.timestampMs - this._lastTimestampMs) * 0.001));
    this._lastTimestampMs = args.timestampMs;

    const anchorChanged = this._updateAnchor(camera, args.bottomRadiusMetres);
    const frame = this._frame!;
    const camG = this._observerGnomonic(camera, frame);

    const headingRad = (settings.windHeadingDeg * Math.PI) / 180;
    const windDir = this._windDirOnAnchor(camera, frame, Math.sin(headingRad), Math.cos(headingRad));
    const windSpeed = Math.max(0, settings.windSpeedMetresPerSecond);
    this._windAdvectX += windDir[0] * windSpeed * dtSec;
    this._windAdvectY += windDir[1] * windSpeed * dtSec;
    const shiftX = this._anchorStepX * LOW3D_ANCHOR_STEP_METRES + this._windAdvectX;
    const shiftY = this._anchorStepY * LOW3D_ANCHOR_STEP_METRES + this._windAdvectY;

    const realismMode = args.debug.realismMode ?? 'physical';
    const macroModel = args.debug.macroModel ?? 'plume';
    const regime = resolveLow3DRegimeParams(settings, realismMode);
    const settingsSig = `${this._settingsSignature(settings)}|${realismMode}|${macroModel}`;
    const fullRebuild =
      this._needsFullRebuild ||
      anchorChanged ||
      camera.cameraCut ||
      settingsSig !== this._lastSettingsSig ||
      this._levelPlacement.some((p) => p === undefined);
    const bakeLevels = fullRebuild ? [3, 2, 1, 0] : this._pickIncrementalLevel(camG, shiftX, shiftY);
    for (const level of bakeLevels) {
      this._levelPlacement[level] = computeLow3DLevelPlacement(
        LOW3D_LEVELS[level]!,
        camG.x,
        camG.y,
        this._anchorStepX,
        this._anchorStepY
      );
      this._bakedShiftX[level] = shiftX;
      this._bakedShiftY[level] = shiftY;
    }

    const lightDir = this._dominantLightDir(light, camera);
    const lightRotated =
      this._bakedLightDir === undefined || dot3(lightDir, this._bakedLightDir) < LIGHT_REBAKE_COS;
    const syncLightAll = fullRebuild || light.timeCut || this._bakedLightDir === undefined;
    if (syncLightAll) {
      this._bakedLightDir = lightDir;
      this._lightStripeNext.fill(LOW3D_LIGHT_XY);
    } else {
      if (lightRotated) {
        this._bakedLightDir = lightDir;
        this._lightStripeNext.fill(0);
      }
      for (const level of bakeLevels) {
        this._lightStripeNext[level] = 0;
      }
    }

    const common: CommonPackState = {
      frame,
      camera,
      regime,
      settings,
      windDir,
      debug: args.debug,
      primaryIsSun: light.sunLux > 0,
      flags:
        (args.hasSceneDepth ? LOW3D_FLAG_SCENE_DEPTH : 0) |
        (settings.quality === 'low' ? LOW3D_FLAG_LOW_TIER : 0),
      elapsedSec: (args.timestampMs * 0.001) % 86400,
      fullRebuild,
    };
    const passes = this._planPasses(groups, args.pipelines, common, bakeLevels, syncLightAll);
    this._encodePasses(args.encoder, args.sharedGroup, passes, args.tsSlot);

    this._packSlot(this._marchViews, 0, common, 0, 0, 0, shiftX, shiftY);
    this.device.queue.writeBuffer(this._marchParamsBuf, 0, this._marchViews.bytes, 0, LOW3D_PARAMS_BYTES);

    if (fullRebuild) {
      this._needsFullRebuild = false;
      this._lastSettingsSig = settingsSig;
    }
    return passes.length > 0;
  }

  /** Release every tracked GPU resource. Idempotent. */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._groups = undefined;
    this.tracker.releaseTexture(this._fieldTex);
    this.tracker.releaseTexture(this._lightTex);
    this.tracker.releaseTexture(this._envTex);
    this.tracker.releaseBuffer(this._brickBuf);
    this.tracker.releaseBuffer(this._plumeCountsBuf);
    this.tracker.releaseBuffer(this._plumeBuf);
    this.tracker.releaseBuffer(this._skyAmbBuf);
    this.tracker.releaseBuffer(this._bakeParamsBuf);
    this.tracker.releaseBuffer(this._marchParamsBuf);
  }

  /**
   * Create or re-center the shared anchor frame. Re-centering moves the anchor by whole
   * `LOW3D_ANCHOR_STEP_METRES` quanta on the current gnomonic plane and parallel-transports the basis.
   *
   * @returns Whether the anchor changed (all levels must be rebuilt).
   */
  private _updateAnchor(camera: UnifiedCloudFrameCamera, radiusMetres: number): boolean {
    const up: Vec3Tuple = [camera.unitUp[0], camera.unitUp[1], camera.unitUp[2]];
    if (this._frame === undefined || this._frame.radiusMetres !== radiusMetres) {
      this._frame = createInitialGnomonicFrame(up, radiusMetres);
      return true;
    }
    let changed = false;
    for (let iter = 0; iter < MAX_REANCHOR_ITERATIONS; iter++) {
      const frame = this._frame;
      let camG: GnomonicPoint;
      try {
        camG = spherePositionToGnomonic(camera.mappedPosition, frame);
      } catch {
        // Observer jumped beyond the gnomonic hemisphere: restart the frame (airmass continuity is moot).
        this._frame = createInitialGnomonicFrame(up, radiusMetres);
        return true;
      }
      if (Math.hypot(camG.x, camG.y) <= LOW3D_REANCHOR_METRES) {
        break;
      }
      const stepX = Math.round(camG.x / LOW3D_ANCHOR_STEP_METRES);
      const stepY = Math.round(camG.y / LOW3D_ANCHOR_STEP_METRES);
      const ox = stepX * LOW3D_ANCHOR_STEP_METRES;
      const oy = stepY * LOW3D_ANCHOR_STEP_METRES;
      const r = frame.radiusMetres;
      const nextUp: Vec3Tuple = [
        frame.up[0] * r + frame.east[0] * ox + frame.north[0] * oy,
        frame.up[1] * r + frame.east[1] * ox + frame.north[1] * oy,
        frame.up[2] * r + frame.east[2] * ox + frame.north[2] * oy,
      ];
      this._frame = transportGnomonicFrame(frame, nextUp);
      this._anchorStepX += stepX;
      this._anchorStepY += stepY;
      changed = true;
    }
    return changed;
  }

  private _observerGnomonic(camera: UnifiedCloudFrameCamera, frame: GnomonicTangentFrame): GnomonicPoint {
    try {
      return spherePositionToGnomonic(camera.mappedPosition, frame);
    } catch {
      return { x: 0, y: 0, altitudeMetres: camera.heightMetres };
    }
  }

  /** Project the local ENU wind heading onto the anchor gnomonic axes (unit length, East fallback). */
  private _windDirOnAnchor(
    camera: UnifiedCloudFrameCamera,
    frame: GnomonicTangentFrame,
    eastWeight: number,
    northWeight: number
  ): [number, number] {
    const wx = camera.east[0] * eastWeight + camera.north[0] * northWeight;
    const wy = camera.east[1] * eastWeight + camera.north[1] * northWeight;
    const wz = camera.east[2] * eastWeight + camera.north[2] * northWeight;
    const ax = wx * frame.east[0] + wy * frame.east[1] + wz * frame.east[2];
    const ay = wx * frame.north[0] + wy * frame.north[1] + wz * frame.north[2];
    const len = Math.hypot(ax, ay);
    return len > 1e-9 ? [ax / len, ay / len] : [1, 0];
  }

  private _dominantLightDir(light: UnifiedCloudFrameLight, camera: UnifiedCloudFrameCamera): Vec3Tuple {
    if (light.sunLux > 0) {
      return [light.sunDirectionMapped[0], light.sunDirectionMapped[1], light.sunDirectionMapped[2]];
    }
    if (light.moonLux > 0) {
      return [light.moonDirectionMapped[0], light.moonDirectionMapped[1], light.moonDirectionMapped[2]];
    }
    return [camera.unitUp[0], camera.unitUp[1], camera.unitUp[2]];
  }

  private _settingsSignature(settings: UnifiedCloudSettings): string {
    return [
      settings.lowCloudRegime,
      settings.quality,
      settings.cloudShapeStyle,
      quant(settings.coverage, 100),
      quant(settings.densityScale, 100),
      quant(settings.baseAltitudeMetres, 1),
      quant(settings.topAltitudeMetres, 1),
      quant(settings.windHeadingDeg, 1),
    ].join('|');
  }

  /**
   * Select at most one level to re-bake incrementally: the finest level whose advection-displaced content
   * center drifted beyond `12.5%` of its half span from the observer, or whose advection exceeds 8 voxels.
   */
  private _pickIncrementalLevel(camG: GnomonicPoint, shiftX: number, shiftY: number): number[] {
    for (let level = 0; level < LOW3D_LEVEL_COUNT; level++) {
      const spec = LOW3D_LEVELS[level]!;
      const place = this._levelPlacement[level]!;
      const dX = shiftX - this._bakedShiftX[level]!;
      const dY = shiftY - this._bakedShiftY[level]!;
      const effCenterX = place.gxCenterM - dX;
      const effCenterY = place.gyCenterM - dY;
      const drift = Math.max(Math.abs(camG.x - effCenterX), Math.abs(camG.y - effCenterY));
      const advected = Math.hypot(dX, dY) > ADVECTION_REBAKE_VOXELS * spec.voxelXY;
      if (drift > LEVEL_RECENTER_FRACTION * spec.halfSpanM || advected) {
        return [level];
      }
    }
    return [];
  }

  /**
   * Level placements expressed relative to the airmass shift `(refX, refY)`: level `l` is displaced by
   * `ref - bakedShift[l]` so sampling `(gx, gy)` in any level returns the field at `(gx, gy) + ref`.
   */
  private _levelsRelativeTo(refX: number, refY: number): readonly Low3DLevelPlacement[] {
    this._relativeLevels.length = 0;
    for (let level = 0; level < LOW3D_LEVEL_COUNT; level++) {
      const place = this._levelPlacement[level]!;
      const dX = refX - this._bakedShiftX[level]!;
      const dY = refY - this._bakedShiftY[level]!;
      this._relativeLevels.push(
        dX === 0 && dY === 0
          ? place
          : {
              gxCenterM: place.gxCenterM - dX,
              gyCenterM: place.gyCenterM - dY,
              wrapOffX: place.wrapOffX,
              wrapOffY: place.wrapOffY,
              originCellX: place.originCellX,
              originCellY: place.originCellY,
            }
      );
    }
    return this._relativeLevels;
  }

  private _packSlot(
    views: ReturnType<typeof createLow3DParamsViews>,
    slot: number,
    common: CommonPackState,
    activeLevel: number,
    stripeStartY: number,
    stripeCountY: number,
    refShiftX: number,
    refShiftY: number
  ): void {
    const { frame, camera, settings } = common;
    const r = frame.radiusMetres;
    const [hWinLoM, hWinHiM] = computeLow3DActiveAltitudeWindow(common.regime);
    const input: Low3DParamsInput = {
      anchorEast: frame.east,
      anchorNorth: frame.north,
      anchorUp: frame.up,
      planetRadiusM: r,
      coverage: settings.coverage,
      camRelAnchor: [
        camera.mappedPosition[0] - frame.up[0] * r,
        camera.mappedPosition[1] - frame.up[1] * r,
        camera.mappedPosition[2] - frame.up[2] * r,
      ],
      obsHeightM: camera.heightMetres,
      levels: this._levelsRelativeTo(refShiftX, refShiftY),
      regime: common.regime,
      windDirX: common.windDir[0],
      windDirY: common.windDir[1],
      sigmaMax: Math.min(
        LOW3D_SIGMA_CAP_NORM,
        (LOW3D_SIGMA_MAX * Math.min(3, Math.max(0, settings.densityScale))) / 1.16
      ),
      detailStrength: common.debug.detailStrength ?? Math.min(1, Math.max(0, settings.detailErosion / 0.54)),
      debugMode: common.debug.debugMode ?? (0 as Low3DDebugMode),
      primaryIsSun: common.primaryIsSun,
      activeLevel,
      stripeStartY,
      stripeCountY,
      fullRebuild: common.fullRebuild,
      seedSalt: LOW3D_DEFAULT_SEED_SALT,
      flags: common.flags,
      airmassShiftX: refShiftX,
      airmassShiftY: refShiftY,
      elapsedSec: common.elapsedSec,
      realismMode: common.debug.realismMode ?? 'physical',
      macroModel: common.debug.macroModel ?? 'plume',
      hWinLoM,
      hWinHiM,
    };
    packLow3DParams(
      views,
      slot * (views === this._marchViews ? LOW3D_PARAMS_BYTES : LOW3D_PARAMS_SLOT_STRIDE),
      input
    );
  }

  /** Allocate uniform slots and build the ordered pass list (coarse-to-fine levels, bricks, sky, light). */
  private _planPasses(
    groups: BakeGroups,
    pipelines: LowCloudVolumeCachePipelines,
    common: CommonPackState,
    bakeLevels: readonly number[],
    syncLightAll: boolean
  ): BakePass[] {
    const passes: BakePass[] = [];
    let slot = 0;
    const take = (level: number, stripeStartY: number, stripeCountY: number): number => {
      const s = slot++;
      this._packSlot(
        this._bakeViews,
        s,
        common,
        level,
        stripeStartY,
        stripeCountY,
        this._bakedShiftX[level]!,
        this._bakedShiftY[level]!
      );
      return s;
    };

    for (const level of bakeLevels) {
      const spec = LOW3D_LEVELS[level]!;
      passes.push({
        label: `ucLow3dEnvBake_L${level}`,
        dispatches: [
          {
            pipeline: pipelines.envBakePipeline,
            group: groups.env,
            slot: take(level, 0, LOW3D_ENV_XY),
            x: LOW3D_ENV_XY / 8,
            y: LOW3D_ENV_XY / 8,
            z: 1,
          },
        ],
      });
      passes.push({
        label: `ucLow3dPlumeBake_L${level}`,
        clearCountsLevel: level,
        dispatches: [
          {
            pipeline: pipelines.plumeBakePipeline,
            group: groups.plume,
            slot: take(level, 0, LOW3D_PLUME_TILE_XY),
            x: LOW3D_PLUME_TILE_XY / 8,
            y: LOW3D_PLUME_TILE_XY / 8,
            z: 1,
          },
        ],
      });
      passes.push({
        label: `ucLow3dFieldBake_L${level}`,
        dispatches: [
          {
            pipeline: pipelines.fieldBakePipeline,
            group: groups.field,
            slot: take(level, 0, LOW3D_FIELD_XY),
            x: LOW3D_FIELD_XY / 4,
            y: LOW3D_FIELD_XY / 4,
            z: Math.ceil(spec.fieldZCount / 4),
          },
        ],
      });
    }
    if (bakeLevels.length > 0) {
      passes.push({
        label: 'ucLow3dBrickReduce',
        dispatches: [
          {
            pipeline: pipelines.brickReducePipeline,
            group: groups.brick,
            slot: take(bakeLevels[bakeLevels.length - 1]!, 0, LOW3D_FIELD_XY),
            x: LOW3D_BRICK_DIM / 4,
            y: LOW3D_BRICK_DIM / 4,
            z: LOW3D_BRICK_DIM / 4,
          },
        ],
      });
    }

    const lightDispatches: BakeDispatch[] = [
      { pipeline: pipelines.skyReducePipeline, group: groups.light, slot: take(0, 0, 0), x: 1, y: 1, z: 1 },
    ];
    for (let level = LOW3D_LEVEL_COUNT - 1; level >= 0; level--) {
      const spec = LOW3D_LEVELS[level]!;
      if (syncLightAll) {
        lightDispatches.push({
          pipeline: pipelines.lightBakePipeline,
          group: groups.light,
          slot: take(level, 0, LOW3D_LIGHT_XY),
          x: LOW3D_LIGHT_XY / 4,
          y: LOW3D_LIGHT_XY / 4,
          z: Math.ceil(spec.lightZCount / 4),
        });
      } else {
        const nextRow = this._lightStripeNext[level]!;
        if (nextRow < LOW3D_LIGHT_XY) {
          const rows = Math.min(LIGHT_STRIPE_ROWS, LOW3D_LIGHT_XY - nextRow);
          this._lightStripeNext[level] = nextRow + rows;
          lightDispatches.push({
            pipeline: pipelines.lightBakePipeline,
            group: groups.light,
            slot: take(level, nextRow, rows),
            x: LOW3D_LIGHT_XY / 4,
            y: Math.ceil(rows / 4),
            z: Math.ceil(spec.lightZCount / 4),
          });
        }
      }
    }
    passes.push({ label: 'ucLow3dSkyReduceAndLightBake', dispatches: lightDispatches });

    if (slot > LOW3D_BAKE_PARAM_SLOTS) {
      throw new RangeError(`low3d bake planned ${slot} uniform slots (> ${LOW3D_BAKE_PARAM_SLOTS}).`);
    }
    this.device.queue.writeBuffer(
      this._bakeParamsBuf,
      0,
      this._bakeViews.bytes,
      0,
      slot * LOW3D_PARAMS_SLOT_STRIDE
    );
    return passes;
  }

  private _encodePasses(
    enc: GPUCommandEncoder,
    sharedGroup: GPUBindGroup,
    passes: readonly BakePass[],
    tsSlot: LowCloudUpdateArgs['tsSlot']
  ): void {
    const countsPerLevelBytes = LOW3D_PLUME_TILE_XY * LOW3D_PLUME_TILE_XY * 4;
    for (let i = 0; i < passes.length; i++) {
      const p = passes[i]!;
      if (p.clearCountsLevel !== undefined) {
        // Plume bake fills each tile from zero; clearing keeps stale counts of a skipped tile from leaking.
        enc.clearBuffer(this._plumeCountsBuf, p.clearCountsLevel * countsPerLevelBytes, countsPerLevelBytes);
      }
      const isFirst = i === 0;
      const isLast = i === passes.length - 1;
      const timestampWrites: GPUComputePassTimestampWrites | undefined =
        tsSlot !== undefined && (isFirst || isLast)
          ? {
              querySet: tsSlot.querySet,
              ...(isFirst ? { beginningOfPassWriteIndex: 14 } : {}),
              ...(isLast ? { endOfPassWriteIndex: 15 } : {}),
            }
          : undefined;
      // Separate passes guarantee storage-written textures/buffers are complete before later passes sample them.
      const pass = enc.beginComputePass({ label: p.label, ...(timestampWrites ? { timestampWrites } : {}) });
      pass.setBindGroup(0, sharedGroup);
      for (const d of p.dispatches) {
        pass.setPipeline(d.pipeline);
        pass.setBindGroup(1, d.group, [d.slot * LOW3D_PARAMS_SLOT_STRIDE]);
        pass.dispatchWorkgroups(d.x, d.y, d.z);
      }
      pass.end();
    }
    if (tsSlot !== undefined && passes.length > 0) {
      tsSlot.mask |= 1 << 7;
    }
  }
}

interface CommonPackState {
  readonly frame: GnomonicTangentFrame;
  readonly camera: UnifiedCloudFrameCamera;
  readonly regime: Low3DRegimeParams;
  readonly settings: UnifiedCloudSettings;
  readonly windDir: readonly [number, number];
  readonly debug: Low3DDebugOptions;
  readonly primaryIsSun: boolean;
  readonly flags: number;
  readonly elapsedSec: number;
  readonly fullRebuild: boolean;
}
