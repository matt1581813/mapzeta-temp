import type {
  UnifiedCloudQuality,
  UnifiedCloudSettings,
} from '../../../../../shared/volume/UnifiedClouds.js';
import {
  UNIFORM_REGION_OFFSET,
  UNIFORM_SYNOPTIC_OFFSET,
  type UnifiedCloudFrameCamera,
  type UnifiedCloudFrameLight,
} from '../core/CloudFrameStatePacker.js';
import {
  CLOUD_V2_FAR_HALF_SPAN_METRES,
  CLOUD_V2_MAX_ALTITUDE_METRES,
  CLOUD_V2_NEAR_HALF_SPAN_METRES,
  CloudClipmapAnchorController,
  spherePositionToGnomonic,
  type GnomonicTangentFrame,
  type Vec3Tuple,
} from '../geometry/CloudClipmapGeometry.js';

export const V2_PARAMS_BYTES = 256;
export const V2_BAKE_SLOTS = 8;
export const V2_NEAR_XY = 160;
export const V2_NEAR_Z = 88;
export const V2_FAR_XY = 160;
export const V2_FAR_Z = 64;
export const V2_COLUMN_XY = 256;
export const V2_FAR_LIGHT_XY = 160;
export const V2_FAR_LIGHT_Z = 48;
export const V2_BRICK_SZ = 8;
export const V2_NEAR_BX = V2_NEAR_XY / V2_BRICK_SZ; // 20
export const V2_NEAR_BY = V2_NEAR_XY / V2_BRICK_SZ; // 20
export const V2_NEAR_BZ = V2_NEAR_Z / V2_BRICK_SZ; // 11
export const V2_FAR_BX = V2_FAR_XY / V2_BRICK_SZ; // 20
export const V2_FAR_BY = V2_FAR_XY / V2_BRICK_SZ; // 20
export const V2_FAR_BZ = V2_FAR_Z / V2_BRICK_SZ; // 8
export const V2_TOTAL_BRICKS = V2_NEAR_BX * V2_NEAR_BY * V2_NEAR_BZ + V2_FAR_BX * V2_FAR_BY * V2_FAR_BZ; // 7600
export const V2_BRICK_BUFFER_BYTES = V2_TOTAL_BRICKS * 8;

const SLOT_COLUMN = 0;
const SLOT_NEAR_FIELD = 1;
const SLOT_FAR_FIELD = 2;
const SLOT_NEAR_BRICK = 3;
const SLOT_FAR_BRICK = 4;
const SLOT_FAR_LIGHT = 5;
const SLOT_NEAR_LIGHT = 6;

export interface CloudVolumeCacheTracker {
  readonly trackTexture: (desc: GPUTextureDescriptor) => GPUTexture;
  readonly releaseTexture: (tex: GPUTexture | undefined) => void;
  readonly trackBuffer: (desc: GPUBufferDescriptor) => GPUBuffer;
  readonly releaseBuffer: (buf: GPUBuffer | undefined) => void;
}

export interface CloudVolumeCacheLayouts {
  readonly v2FieldBakeOutLayout: GPUBindGroupLayout;
  readonly v2BrickOutLayout: GPUBindGroupLayout;
  readonly v2LightBakeOutLayout: GPUBindGroupLayout;
}

export interface CloudVolumeCachePipelines {
  readonly v2ColumnBakePipeline: GPUComputePipeline;
  readonly v2FieldBakePipeline: GPUComputePipeline;
  readonly v2BrickReducePipeline: GPUComputePipeline;
  readonly v2BrickDilatePipeline: GPUComputePipeline;
  readonly v2LightBakePipeline: GPUComputePipeline;
}

export interface CloudVolumeGenerationViews {
  readonly generation: 0 | 1;
  readonly nearMacroView: GPUTextureView;
  readonly farMacroView: GPUTextureView;
  readonly columnView: GPUTextureView;
  readonly nearLightView: GPUTextureView;
  readonly farLightView: GPUTextureView;
  readonly brickOutBuf: GPUBuffer;
  readonly activeParamsBuf: GPUBuffer;
}

interface GenerationResources {
  readonly nearMacroTex: GPUTexture;
  readonly farMacroTex: GPUTexture;
  readonly columnTex: GPUTexture;
  readonly nearLightTex: GPUTexture;
  readonly farLightTex: GPUTexture;
  readonly nearMacroView: GPUTextureView;
  readonly farMacroView: GPUTextureView;
  readonly columnView: GPUTextureView;
  readonly nearLightView: GPUTextureView;
  readonly farLightView: GPUTextureView;
  readonly brickRawBuf: GPUBuffer;
  readonly brickOutBuf: GPUBuffer;
  readonly colFieldNearGroup: GPUBindGroup;
  readonly colFieldFarGroup: GPUBindGroup;
  readonly brickNearGroup: GPUBindGroup;
  readonly brickFarGroup: GPUBindGroup;
  readonly lightFarGroup: GPUBindGroup;
  readonly lightNearGroup: GPUBindGroup;
}

type StagingStage = 'idle' | 'column' | 'nearField' | 'farField' | 'bricks' | 'farLight' | 'nearLight';

interface StagingJob {
  readonly generation: 0 | 1;
  readonly frame: GnomonicTangentFrame;
  readonly lightOnly: boolean;
  stage: StagingStage;
  cursorY: number;
}

function quant(v: number, scale: number): number {
  return Math.round(v * scale);
}

/**
 * Dual-generation (Gen A/B) 3D authoritative cloud volume cache:
 *   - Near 160x160x88 (41 km x 19,968 m) + Far 160x160x64 (320 km x 19,968 m) rgba16float signed fields
 *   - 256x256 rgba16float Near physical column summary (LCL flat base & altitude pruning)
 *   - 7,600-brick conservative occupancy buffer (64-thread workgroup reduction + 3x3x3 halo dilation)
 *   - Far (160x160x48) -> Near (192x192x64 High / 128x128x48 Med&Low) T-space multiplicative light cache
 * Zero torn cross-generation reads: rendering reads `activeGeneration` exclusively while background
 * striped updates fill `stagingGeneration` and flip atomically on completion.
 */
export class CloudVolumeCache {
  private readonly _activeParamsBuf: GPUBuffer;
  private readonly _bakeParamsBuf: GPUBuffer;
  private readonly _dummyFarLightTex: GPUTexture;
  private readonly _dummyFarLightView: GPUTextureView;
  private readonly _activeBytes = new ArrayBuffer(V2_PARAMS_BYTES);
  private readonly _activeF32 = new Float32Array(this._activeBytes);
  private readonly _activeU32 = new Uint32Array(this._activeBytes);
  private readonly _bakeBytes = new ArrayBuffer(V2_PARAMS_BYTES * V2_BAKE_SLOTS);
  private readonly _bakeF32 = new Float32Array(this._bakeBytes);
  private readonly _bakeU32 = new Uint32Array(this._bakeBytes);

  private _layouts: CloudVolumeCacheLayouts | undefined;
  private _nearLightXY = 0;
  private _nearLightZ = 0;
  private _gens: [GenerationResources, GenerationResources] | undefined;
  private _anchorCtrl: CloudClipmapAnchorController | undefined;
  private _activeGeneration: 0 | 1 = 0;
  private _initialized = false;
  private _staging: StagingJob | undefined;
  private _pendingNearLightOnly = false;
  private _lastFullSig = '';
  private _lastSoftSig = '';
  private _lastLightSig = '';
  private readonly _genDrift: [[number, number, number], [number, number, number]] = [
    [0, 0, 0],
    [0, 0, 0],
  ];
  private _destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly tracker: CloudVolumeCacheTracker
  ) {
    this._activeParamsBuf = tracker.trackBuffer({
      label: 'ucV2ActiveParams',
      size: V2_PARAMS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._bakeParamsBuf = tracker.trackBuffer({
      label: 'ucV2BakeParams',
      size: V2_PARAMS_BYTES * V2_BAKE_SLOTS,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._dummyFarLightTex = tracker.trackTexture({
      label: 'ucV2DummyFarLight',
      size: [1, 1, 1],
      dimension: '3d',
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this._dummyFarLightView = this._dummyFarLightTex.createView({ dimension: '3d' });
  }

  configure(layouts: CloudVolumeCacheLayouts): void {
    this._layouts = layouts;
  }

  get activeGeneration(): 0 | 1 {
    return this._activeGeneration;
  }

  get isInitialized(): boolean {
    return this._initialized;
  }

  invalidateAll(): void {
    this._initialized = false;
    this._staging = undefined;
    this._pendingNearLightOnly = false;
    this._lastFullSig = '';
    this._lastSoftSig = '';
    this._lastLightSig = '';
  }

  invalidateLightOnly(): void {
    this._lastLightSig = '';
  }

  /** Ensure dual-generation 3D textures match the quality tier's Near Light resolution. */
  ensureAllocated(quality: UnifiedCloudQuality, onReallocated?: () => void): boolean {
    const wantNearXY = quality === 'high' || quality === 'reference' ? 192 : 128;
    const wantNearZ = quality === 'high' || quality === 'reference' ? 64 : 48;
    if (this._gens !== undefined && this._nearLightXY === wantNearXY && this._nearLightZ === wantNearZ) {
      return false;
    }
    this._releaseGenerations();
    this._nearLightXY = wantNearXY;
    this._nearLightZ = wantNearZ;
    this._gens = [this._allocateGeneration(0), this._allocateGeneration(1)];
    this.invalidateAll();
    onReallocated?.();
    return true;
  }

  getGenerationViews(gen: 0 | 1): CloudVolumeGenerationViews {
    const g = this._gens![gen];
    return {
      generation: gen,
      nearMacroView: g.nearMacroView,
      farMacroView: g.farMacroView,
      columnView: g.columnView,
      nearLightView: g.nearLightView,
      farLightView: g.farLightView,
      brickOutBuf: g.brickOutBuf,
      activeParamsBuf: this._activeParamsBuf,
    };
  }

  /**
   * Prepare active uniform buffer + encode any needed P2–P5 cache update dispatches into `enc`.
   * Returns `true` if any compute work was encoded (so caller can tag timestamp pair 7).
   */
  updateAndEncode(
    enc: GPUCommandEncoder,
    sharedGroup: GPUBindGroup,
    bakeMaterialGroup: GPUBindGroup,
    pipelines: CloudVolumeCachePipelines,
    camera: UnifiedCloudFrameCamera,
    light: UnifiedCloudFrameLight,
    settings: UnifiedCloudSettings,
    uniformData: Float32Array,
    bottomRadiusMetres: number,
    hasSceneDepth: boolean,
    timestampMs: number,
    lowDriftMetres: readonly [number, number, number] = [0, 0, 0],
    tsSlot?: { querySet: GPUQuerySet; mask: number }
  ): boolean {
    if (this._destroyed || this._gens === undefined) {
      return false;
    }

    const obsUp: Vec3Tuple = [camera.unitUp[0], camera.unitUp[1], camera.unitUp[2]];
    if (this._anchorCtrl === undefined) {
      this._anchorCtrl = new CloudClipmapAnchorController(obsUp, bottomRadiusMetres);
    }

    const anchorState = this._anchorCtrl.updateObserver(obsUp);
    const activeFrame = anchorState.activeFrame;
    const shouldSwapAnchor =
      anchorState.prewarmActive &&
      anchorState.distanceFromActiveMetres >= this._anchorCtrl.commitDistanceMetres;

    // Dominant light direction + elevation angle.
    const useSun = light.sunLux > 0;
    const lightDir: Vec3Tuple = useSun
      ? [light.sunDirectionMapped[0], light.sunDirectionMapped[1], light.sunDirectionMapped[2]]
      : light.moonLux > 0
        ? [light.moonDirectionMapped[0], light.moonDirectionMapped[1], light.moonDirectionMapped[2]]
        : [0, 0, 1];
    const muLight = lightDir[0] * obsUp[0] + lightDir[1] * obsUp[1] + lightDir[2] * obsUp[2];
    const sunElevRad = Math.asin(Math.max(-1, Math.min(1, muLight)));

    // Split dirty signatures into:
    //   - fullSig: structural / instant preset / camera-cut changes requiring immediate synchronous full bake
    //   - softSig: continuous slow drift (wind / time) eligible for smooth background staging stripes
    //   - lightSig: solar/lunar angle or high-cloud shadow changes requiring Far->Near light rebake
    const syn = UNIFORM_SYNOPTIC_OFFSET;
    const reg = UNIFORM_REGION_OFFSET;
    const fullSig = [
      settings.enabled ? 1 : 0,
      settings.lowCloudEnabled ? 1 : 0,
      settings.quality,
      quant(settings.coverage, 50),
      quant(settings.densityScale, 50),
      quant(settings.baseAltitudeMetres, 1),
      quant(settings.topAltitudeMetres, 1),
      quant(settings.vdbBlendWeight, 50),
      settings.globalCloudEnabled ? 1 : 0,
      quant(uniformData[256]!, 10), // globalReady
      quant(uniformData[257]!, 50), // globalCloudBlend
      quant(uniformData[258]!, 10), // globalClimateDrive
      quant(settings.globalCloudLongitudeOffsetDeg, 20),
      quant(uniformData[reg + 4]!, 10), // region active flag
      quant(uniformData[syn + 15]!, 10), // synoptic cyclone active flag (synopticD.w)
      quant(uniformData[syn + 0]!, 100), // synoptic cyclone center X (synopticA.x)
      quant(uniformData[syn + 1]!, 100), // synoptic cyclone center Y (synopticA.y)
      quant(uniformData[syn + 3]!, 50), // synoptic cyclone intensity (synopticA.w)
    ].join('|');

    // Continuous GPU sub-voxel windShift smoothly advects active 3D macro/light/brick grids every frame in sync
    // with fine detail phases & temporal wind reprojection, so background generational rebakes only need to refresh
    // every ~384 m (4x fewer bakes, zero periodic snap, zero wind-drift ghosting!).
    const driftCellM = 384.0;
    const activeBakedDrift = this._genDrift[this._activeGeneration];
    const windDeltaMag = Math.hypot(
      lowDriftMetres[0] - activeBakedDrift[0],
      lowDriftMetres[1] - activeBakedDrift[1],
      lowDriftMetres[2] - activeBakedDrift[2]
    );
    const windNeedsRebake = windDeltaMag >= driftCellM;
    const softSig = `${quant(settings.detailErosion, 20)}`;

    const lightSig = [
      useSun ? 1 : 0,
      light.moonLux > 0 ? 1 : 0,
      quant(lightDir[0], 400),
      quant(lightDir[1], 400),
      quant(lightDir[2], 400),
      settings.midCloudEnabled ? 1 : 0,
      settings.highCloudEnabled ? 1 : 0,
    ].join('|');

    const needImmediateFull =
      !this._initialized ||
      camera.cameraCut ||
      light.timeCut ||
      fullSig !== this._lastFullSig ||
      shouldSwapAnchor;

    let encodedAny = false;

    if (needImmediateFull) {
      if (shouldSwapAnchor) {
        this._anchorCtrl.commitPendingGeneration();
        this._activeGeneration = this._anchorCtrl.state.activeGeneration;
      }
      const targetFrame = this._anchorCtrl.state.activeFrame;
      this._staging = undefined;
      this._pendingNearLightOnly = false;
      this._encodeFullGenerationBake(
        enc,
        sharedGroup,
        bakeMaterialGroup,
        pipelines,
        this._activeGeneration,
        targetFrame,
        camera,
        lightDir,
        sunElevRad,
        settings,
        hasSceneDepth,
        timestampMs,
        tsSlot
      );
      this._initialized = true;
      this._lastFullSig = fullSig;
      this._lastSoftSig = softSig;
      this._lastLightSig = lightSig;
      this._genDrift[this._activeGeneration][0] = lowDriftMetres[0];
      this._genDrift[this._activeGeneration][1] = lowDriftMetres[1];
      this._genDrift[this._activeGeneration][2] = lowDriftMetres[2];
      encodedAny = true;
    } else {
      // Check whether to start a background staging job (48 km prewarm, wind drift, or light shift).
      if (this._staging === undefined) {
        const stagingGen: 0 | 1 = this._activeGeneration === 0 ? 1 : 0;
        if (anchorState.prewarmActive && anchorState.pendingFrame !== undefined) {
          this._genDrift[stagingGen][0] = lowDriftMetres[0];
          this._genDrift[stagingGen][1] = lowDriftMetres[1];
          this._genDrift[stagingGen][2] = lowDriftMetres[2];
          this._staging = {
            generation: stagingGen,
            frame: anchorState.pendingFrame,
            lightOnly: false,
            stage: 'column',
            cursorY: 0,
          };
        } else if (softSig !== this._lastSoftSig || windNeedsRebake) {
          this._genDrift[stagingGen][0] = lowDriftMetres[0];
          this._genDrift[stagingGen][1] = lowDriftMetres[1];
          this._genDrift[stagingGen][2] = lowDriftMetres[2];
          this._staging = {
            generation: stagingGen,
            frame: activeFrame,
            lightOnly: false,
            stage: 'column',
            cursorY: 0,
          };
          this._lastSoftSig = softSig;
        } else if (this._pendingNearLightOnly) {
          this._encodeLightPassSplit(
            enc,
            sharedGroup,
            bakeMaterialGroup,
            pipelines,
            this._activeGeneration,
            activeFrame,
            camera,
            lightDir,
            sunElevRad,
            settings,
            hasSceneDepth,
            timestampMs,
            false,
            tsSlot
          );
          this._pendingNearLightOnly = false;
          encodedAny = true;
        } else if (lightSig !== this._lastLightSig) {
          // Smooth 2-frame FarLight -> NearLight handoff for slow solar drift keeps every frame strictly within Low <= 1 ms!
          this._encodeLightPassSplit(
            enc,
            sharedGroup,
            bakeMaterialGroup,
            pipelines,
            this._activeGeneration,
            activeFrame,
            camera,
            lightDir,
            sunElevRad,
            settings,
            hasSceneDepth,
            timestampMs,
            true,
            tsSlot
          );
          this._pendingNearLightOnly = true;
          this._lastLightSig = lightSig;
          encodedAny = true;
        }
      }

      const activeStaging = this._staging;
      if (activeStaging !== undefined && activeStaging.stage !== 'idle') {
        encodedAny = this._encodeStagingStep(
          enc,
          sharedGroup,
          bakeMaterialGroup,
          pipelines,
          activeStaging,
          camera,
          lightDir,
          sunElevRad,
          settings,
          hasSceneDepth,
          timestampMs,
          tsSlot
        );
        if ((activeStaging.stage as StagingStage) === 'idle') {
          // Staging generation is 100% complete (Column + Near + Far + Bricks + FarLight + NearLight): flip atomically!
          if (this._anchorCtrl.state.prewarmActive) {
            this._anchorCtrl.commitPendingGeneration();
            this._activeGeneration = this._anchorCtrl.state.activeGeneration;
          } else {
            this._activeGeneration = activeStaging.generation;
          }
          this._staging = undefined;
          this._lastLightSig = lightSig;
        }
      }
    }

    // Always upload fresh UcV2ActiveParams for the current active generation (camera pose & sub-voxel windShift update every frame).
    const finalActiveFrame = this._anchorCtrl.state.activeFrame;
    const curGenDrift = this._genDrift[this._activeGeneration];
    const ddx = lowDriftMetres[0] - curGenDrift[0];
    const ddy = lowDriftMetres[1] - curGenDrift[1];
    const ddz = lowDriftMetres[2] - curGenDrift[2];
    const windShiftGx =
      ddx * finalActiveFrame.east[0] + ddy * finalActiveFrame.east[1] + ddz * finalActiveFrame.east[2];
    const windShiftGy =
      ddx * finalActiveFrame.north[0] + ddy * finalActiveFrame.north[1] + ddz * finalActiveFrame.north[2];
    this._packParamsInto(
      this._activeF32,
      this._activeU32,
      0,
      finalActiveFrame,
      camera,
      lightDir,
      sunElevRad,
      settings,
      hasSceneDepth,
      timestampMs,
      0,
      V2_NEAR_XY,
      0,
      windShiftGx,
      windShiftGy
    );
    this.device.queue.writeBuffer(this._activeParamsBuf, 0, this._activeBytes);

    return encodedAny;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._releaseGenerations();
    this.tracker.releaseBuffer(this._activeParamsBuf);
    this.tracker.releaseBuffer(this._bakeParamsBuf);
    this.tracker.releaseTexture(this._dummyFarLightTex);
  }

  private _releaseGenerations(): void {
    if (!this._gens) {
      return;
    }
    for (const g of this._gens) {
      this.tracker.releaseTexture(g.nearMacroTex);
      this.tracker.releaseTexture(g.farMacroTex);
      this.tracker.releaseTexture(g.columnTex);
      this.tracker.releaseTexture(g.nearLightTex);
      this.tracker.releaseTexture(g.farLightTex);
      this.tracker.releaseBuffer(g.brickRawBuf);
      this.tracker.releaseBuffer(g.brickOutBuf);
    }
    this._gens = undefined;
  }

  private _allocateGeneration(gen: 0 | 1): GenerationResources {
    const dev = this.device;
    const layouts = this._layouts!;
    const mk3d = (label: string, w: number, h: number, d: number): GPUTexture =>
      this.tracker.trackTexture({
        label: `${label}_g${gen}`,
        size: [w, h, d],
        dimension: '3d',
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });

    const nearMacroTex = mk3d('ucV2NearMacro', V2_NEAR_XY, V2_NEAR_XY, V2_NEAR_Z);
    const farMacroTex = mk3d('ucV2FarMacro', V2_FAR_XY, V2_FAR_XY, V2_FAR_Z);
    const columnTex = this.tracker.trackTexture({
      label: `ucV2Column_g${gen}`,
      size: [V2_COLUMN_XY, V2_COLUMN_XY],
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    const nearLightTex = mk3d('ucV2NearLight', this._nearLightXY, this._nearLightXY, this._nearLightZ);
    const farLightTex = mk3d('ucV2FarLight', V2_FAR_LIGHT_XY, V2_FAR_LIGHT_XY, V2_FAR_LIGHT_Z);

    const nearMacroView = nearMacroTex.createView({ dimension: '3d' });
    const farMacroView = farMacroTex.createView({ dimension: '3d' });
    const columnView = columnTex.createView();
    const nearLightView = nearLightTex.createView({ dimension: '3d' });
    const farLightView = farLightTex.createView({ dimension: '3d' });

    const brickRawBuf = this.tracker.trackBuffer({
      label: `ucV2BrickRaw_g${gen}`,
      size: V2_BRICK_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE,
    });
    const brickOutBuf = this.tracker.trackBuffer({
      label: `ucV2BrickOut_g${gen}`,
      size: V2_BRICK_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE,
    });

    const bakeParamBinding: GPUBufferBinding = { buffer: this._bakeParamsBuf, size: V2_PARAMS_BYTES };

    const colFieldNearGroup = dev.createBindGroup({
      layout: layouts.v2FieldBakeOutLayout,
      entries: [
        { binding: 0, resource: bakeParamBinding },
        { binding: 1, resource: columnView },
        { binding: 2, resource: nearMacroView },
      ],
    });
    const colFieldFarGroup = dev.createBindGroup({
      layout: layouts.v2FieldBakeOutLayout,
      entries: [
        { binding: 0, resource: bakeParamBinding },
        { binding: 1, resource: columnView },
        { binding: 2, resource: farMacroView },
      ],
    });
    const brickNearGroup = dev.createBindGroup({
      layout: layouts.v2BrickOutLayout,
      entries: [
        { binding: 0, resource: bakeParamBinding },
        { binding: 1, resource: nearMacroView },
        { binding: 2, resource: { buffer: brickRawBuf } },
        { binding: 3, resource: { buffer: brickOutBuf } },
      ],
    });
    const brickFarGroup = dev.createBindGroup({
      layout: layouts.v2BrickOutLayout,
      entries: [
        { binding: 0, resource: bakeParamBinding },
        { binding: 1, resource: farMacroView },
        { binding: 2, resource: { buffer: brickRawBuf } },
        { binding: 3, resource: { buffer: brickOutBuf } },
      ],
    });
    // Far light writes farLightView and binds dummyFarLightView as read-only input (zero read/write aliasing!).
    const lightFarGroup = dev.createBindGroup({
      layout: layouts.v2LightBakeOutLayout,
      entries: [
        { binding: 0, resource: bakeParamBinding },
        { binding: 1, resource: nearMacroView },
        { binding: 2, resource: farMacroView },
        { binding: 3, resource: this._dummyFarLightView },
        { binding: 4, resource: farLightView },
      ],
    });
    const lightNearGroup = dev.createBindGroup({
      layout: layouts.v2LightBakeOutLayout,
      entries: [
        { binding: 0, resource: bakeParamBinding },
        { binding: 1, resource: nearMacroView },
        { binding: 2, resource: farMacroView },
        { binding: 3, resource: farLightView },
        { binding: 4, resource: nearLightView },
      ],
    });

    return {
      nearMacroTex,
      farMacroTex,
      columnTex,
      nearLightTex,
      farLightTex,
      nearMacroView,
      farMacroView,
      columnView,
      nearLightView,
      farLightView,
      brickRawBuf,
      brickOutBuf,
      colFieldNearGroup,
      colFieldFarGroup,
      brickNearGroup,
      brickFarGroup,
      lightFarGroup,
      lightNearGroup,
    };
  }

  private _packParamsInto(
    f32: Float32Array,
    u32: Uint32Array,
    slotIndex: number,
    frame: GnomonicTangentFrame,
    camera: UnifiedCloudFrameCamera,
    lightDir: Vec3Tuple,
    sunElevRad: number,
    settings: UnifiedCloudSettings,
    hasSceneDepth: boolean,
    timestampMs: number,
    stripeOffsetY: number,
    stripeCountY: number,
    isFar: 0 | 1,
    windShiftGx = 0,
    windShiftGy = 0
  ): void {
    const o = (slotIndex * V2_PARAMS_BYTES) / 4;
    const r = frame.radiusMetres;
    let effEastX = frame.east[0];
    let effEastY = frame.east[1];
    let effEastZ = frame.east[2];
    let effNorthX = frame.north[0];
    let effNorthY = frame.north[1];
    let effNorthZ = frame.north[2];
    let effUpX = frame.up[0];
    let effUpY = frame.up[1];
    let effUpZ = frame.up[2];
    if (windShiftGx !== 0 || windShiftGy !== 0) {
      // Shift virtual anchor strictly along Earth sphere surface by -(windShiftGx * east + windShiftGy * north)
      // so the GPU raymarch samples sub-voxel wind-advected Macro/Light/Column/Brick caches with ZERO extra ALU/VGPRs!
      const rawUpX = r * effUpX - windShiftGx * effEastX - windShiftGy * effNorthX;
      const rawUpY = r * effUpY - windShiftGx * effEastY - windShiftGy * effNorthY;
      const rawUpZ = r * effUpZ - windShiftGx * effEastZ - windShiftGy * effNorthZ;
      const invUp = 1.0 / Math.max(1e-12, Math.hypot(rawUpX, rawUpY, rawUpZ));
      effUpX = rawUpX * invUp;
      effUpY = rawUpY * invUp;
      effUpZ = rawUpZ * invUp;

      const dEU = effEastX * effUpX + effEastY * effUpY + effEastZ * effUpZ;
      effEastX -= dEU * effUpX;
      effEastY -= dEU * effUpY;
      effEastZ -= dEU * effUpZ;
      const invE = 1.0 / Math.max(1e-12, Math.hypot(effEastX, effEastY, effEastZ));
      effEastX *= invE;
      effEastY *= invE;
      effEastZ *= invE;

      const dNU = effNorthX * effUpX + effNorthY * effUpY + effNorthZ * effUpZ;
      const dNE = effNorthX * effEastX + effNorthY * effEastY + effNorthZ * effEastZ;
      effNorthX -= dNU * effUpX + dNE * effEastX;
      effNorthY -= dNU * effUpY + dNE * effEastY;
      effNorthZ -= dNU * effUpZ + dNE * effEastZ;
      const invN = 1.0 / Math.max(1e-12, Math.hypot(effNorthX, effNorthY, effNorthZ));
      effNorthX *= invN;
      effNorthY *= invN;
      effNorthZ *= invN;
    }

    const camRelX = camera.mappedPosition[0] - r * effUpX;
    const camRelY = camera.mappedPosition[1] - r * effUpY;
    const camRelZ = camera.mappedPosition[2] - r * effUpZ;
    const camGn = spherePositionToGnomonic(
      [camera.mappedPosition[0], camera.mappedPosition[1], camera.mappedPosition[2]],
      frame
    );

    const isLow = settings.quality === 'low';
    const isMed = settings.quality === 'medium';
    const isRef = settings.quality === 'reference';
    const nearLightCellM = (2.0 * CLOUD_V2_NEAR_HALF_SPAN_METRES) / Math.max(1, this._nearLightXY);
    const sunElevDeg = (sunElevRad * 180) / Math.PI;
    // Gate 0 G0-3 lock: automatically engage 3 near taps when sunElev < 12 deg on High/Reference.
    const nearTapCount = isLow ? 1.0 : !isMed && sunElevDeg < 12.0 ? 3.0 : 2.0;
    const maxSteps = isLow ? 40.0 : isMed ? 62.0 : isRef ? 116.0 : 74.0;
    const minStepM = isLow ? 112.0 : isMed ? 58.0 : isRef ? 30.0 : 52.0;
    const maxStepM = isLow ? 520.0 : isMed ? 340.0 : isRef ? 190.0 : 285.0;

    // 0: anchorEast (xyz, nearHalfM)
    f32[o + 0] = effEastX;
    f32[o + 1] = effEastY;
    f32[o + 2] = effEastZ;
    f32[o + 3] = CLOUD_V2_NEAR_HALF_SPAN_METRES;
    // 4: anchorNorth (xyz, farHalfM)
    f32[o + 4] = effNorthX;
    f32[o + 5] = effNorthY;
    f32[o + 6] = effNorthZ;
    f32[o + 7] = CLOUD_V2_FAR_HALF_SPAN_METRES;
    // 8: anchorUp (xyz, maxAltM)
    f32[o + 8] = effUpX;
    f32[o + 9] = effUpY;
    f32[o + 10] = effUpZ;
    f32[o + 11] = CLOUD_V2_MAX_ALTITUDE_METRES;
    // 12: camRelAnchorWorld (xyz, planetRadiusM)
    f32[o + 12] = camRelX;
    f32[o + 13] = camRelY;
    f32[o + 14] = camRelZ;
    f32[o + 15] = r;
    // 16: camGnomonic (x, y, altM, nearLightCellM)
    f32[o + 16] = camGn.x + windShiftGx;
    f32[o + 17] = camGn.y + windShiftGy;
    f32[o + 18] = camera.heightMetres;
    f32[o + 19] = nearLightCellM;
    // 20: gridDims (nearXY, nearZ, farXY, farZ)
    u32[o + 20] = V2_NEAR_XY;
    u32[o + 21] = V2_NEAR_Z;
    u32[o + 22] = V2_FAR_XY;
    u32[o + 23] = V2_FAR_Z;
    // 24: lightDims (nearLightXY, nearLightZ, farLightXY, farLightZ)
    u32[o + 24] = this._nearLightXY;
    u32[o + 25] = this._nearLightZ;
    u32[o + 26] = V2_FAR_LIGHT_XY;
    u32[o + 27] = V2_FAR_LIGHT_Z;
    // 28: stripe (offsetY, countY, isFar, flags)
    u32[o + 28] = stripeOffsetY;
    u32[o + 29] = stripeCountY;
    u32[o + 30] = isFar;
    u32[o + 31] = 0;
    // 32: lightDir (xyz, sunElevRad)
    f32[o + 32] = lightDir[0];
    f32[o + 33] = lightDir[1];
    f32[o + 34] = lightDir[2];
    f32[o + 35] = sunElevRad;
    // 36: lightMeta (nearTapCount, detailStrength, hasSceneDepth, timeSec)
    f32[o + 36] = nearTapCount;
    f32[o + 37] = Math.max(0.25, settings.detailErosion * 0.7 + settings.detailCrispness * 0.55);
    f32[o + 38] = hasSceneDepth ? 1.0 : 0.0;
    f32[o + 39] = (timestampMs * 0.001) % 3600.0;
    // 40: marchCtrl (maxSteps, minStepM, maxStepM, lowTierFlag)
    f32[o + 40] = maxSteps;
    f32[o + 41] = minStepM;
    f32[o + 42] = maxStepM;
    f32[o + 43] = isLow ? 1.0 : 0.0;
    // 44: cloudRange (minActiveAltM, maxActiveAltM, vdbBlend, highSunShadowEnable)
    const highSunShadowEnable = !isLow && (settings.midCloudEnabled || settings.highCloudEnabled) ? 1.0 : 0.0;
    f32[o + 44] = Math.max(0.0, settings.baseAltitudeMetres - 240.0);
    f32[o + 45] = Math.min(
      CLOUD_V2_MAX_ALTITUDE_METRES,
      settings.topAltitudeMetres + 1800.0 * Math.max(0.0, settings.vdbBlendWeight) + 400.0
    );
    f32[o + 46] = settings.vdbBlendWeight;
    f32[o + 47] = highSunShadowEnable;
    // 48: windShift (sub-voxel tangent-plane advection offset since active gen bake, 208 B <= 256 B UBO)
    f32[o + 48] = windShiftGx;
    f32[o + 49] = windShiftGy;
    f32[o + 50] = 0.0;
    f32[o + 51] = 0.0;
  }

  private _encodeFullGenerationBake(
    enc: GPUCommandEncoder,
    sharedGroup: GPUBindGroup,
    bakeMaterialGroup: GPUBindGroup,
    pipelines: CloudVolumeCachePipelines,
    genIndex: 0 | 1,
    frame: GnomonicTangentFrame,
    camera: UnifiedCloudFrameCamera,
    lightDir: Vec3Tuple,
    sunElevRad: number,
    settings: UnifiedCloudSettings,
    hasSceneDepth: boolean,
    timestampMs: number,
    tsSlot?: { querySet: GPUQuerySet; mask: number }
  ): void {
    const g = this._gens![genIndex];
    const pack = (slot: number, offY: number, cntY: number, isFar: 0 | 1): void =>
      this._packParamsInto(
        this._bakeF32,
        this._bakeU32,
        slot,
        frame,
        camera,
        lightDir,
        sunElevRad,
        settings,
        hasSceneDepth,
        timestampMs,
        offY,
        cntY,
        isFar
      );
    pack(SLOT_COLUMN, 0, V2_COLUMN_XY, 0);
    pack(SLOT_NEAR_FIELD, 0, V2_NEAR_XY, 0);
    pack(SLOT_FAR_FIELD, 0, V2_FAR_XY, 1);
    pack(SLOT_NEAR_BRICK, 0, V2_NEAR_BY, 0);
    pack(SLOT_FAR_BRICK, 0, V2_FAR_BY, 1);
    pack(SLOT_FAR_LIGHT, 0, V2_FAR_LIGHT_XY, 1);
    pack(SLOT_NEAR_LIGHT, 0, this._nearLightXY, 0);
    this.device.queue.writeBuffer(this._bakeParamsBuf, 0, this._bakeBytes);

    // Separate compute passes guarantee zero read/write texture usage aliasing within a single pass
    // (WebGPU requires ending a pass before a storage-written texture is sampled as TEXTURE_BINDING).
    {
      const pass = enc.beginComputePass({
        label: `ucV2FieldBake_g${genIndex}`,
        ...(tsSlot ? { timestampWrites: { querySet: tsSlot.querySet, beginningOfPassWriteIndex: 14 } } : {}),
      });
      pass.setBindGroup(0, sharedGroup);
      pass.setBindGroup(1, bakeMaterialGroup);
      // P2: 2D Physical Column Summary (256x256)
      pass.setPipeline(pipelines.v2ColumnBakePipeline);
      pass.setBindGroup(2, g.colFieldNearGroup, [SLOT_COLUMN * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_COLUMN_XY / 8, V2_COLUMN_XY / 8, 1);
      // P3: Near & Far 3D Signed Metric Macro Fields
      pass.setPipeline(pipelines.v2FieldBakePipeline);
      pass.setBindGroup(2, g.colFieldNearGroup, [SLOT_NEAR_FIELD * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_NEAR_XY / 4, V2_NEAR_XY / 4, V2_NEAR_Z / 4);
      pass.setBindGroup(2, g.colFieldFarGroup, [SLOT_FAR_FIELD * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_FAR_XY / 4, V2_FAR_XY / 4, V2_FAR_Z / 4);
      pass.end();
    }
    {
      const pass = enc.beginComputePass({ label: `ucV2BrickBake_g${genIndex}` });
      pass.setBindGroup(0, sharedGroup);
      pass.setBindGroup(1, bakeMaterialGroup);
      // P4: 64-thread Workgroup Brick Reduce + 3x3x3 Conservative Halo Dilate
      pass.setPipeline(pipelines.v2BrickReducePipeline);
      pass.setBindGroup(2, g.brickNearGroup, [SLOT_NEAR_BRICK * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_NEAR_BX, V2_NEAR_BY, V2_NEAR_BZ);
      pass.setBindGroup(2, g.brickFarGroup, [SLOT_FAR_BRICK * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_FAR_BX, V2_FAR_BY, V2_FAR_BZ);

      pass.setPipeline(pipelines.v2BrickDilatePipeline);
      pass.setBindGroup(2, g.brickNearGroup, [SLOT_NEAR_BRICK * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(
        Math.ceil(V2_NEAR_BX / 4),
        Math.ceil(V2_NEAR_BY / 4),
        Math.ceil(V2_NEAR_BZ / 2)
      );
      pass.setBindGroup(2, g.brickFarGroup, [SLOT_FAR_BRICK * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(Math.ceil(V2_FAR_BX / 4), Math.ceil(V2_FAR_BY / 4), Math.ceil(V2_FAR_BZ / 2));
      pass.end();
    }
    {
      // P5a: Far Light (writes farLightTex while reading dummyFarLightView)
      const pass = enc.beginComputePass({ label: `ucV2FarLightBake_g${genIndex}` });
      pass.setBindGroup(0, sharedGroup);
      pass.setBindGroup(1, bakeMaterialGroup);
      pass.setPipeline(pipelines.v2LightBakePipeline);
      pass.setBindGroup(2, g.lightFarGroup, [SLOT_FAR_LIGHT * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_FAR_LIGHT_XY / 4, V2_FAR_LIGHT_XY / 4, V2_FAR_LIGHT_Z / 4);
      pass.end();
    }
    {
      // P5b: Near Light (reads farLightTex, writes nearLightTex)
      const pass = enc.beginComputePass({
        label: `ucV2NearLightBake_g${genIndex}`,
        ...(tsSlot ? { timestampWrites: { querySet: tsSlot.querySet, endOfPassWriteIndex: 15 } } : {}),
      });
      pass.setBindGroup(0, sharedGroup);
      pass.setBindGroup(1, bakeMaterialGroup);
      pass.setPipeline(pipelines.v2LightBakePipeline);
      pass.setBindGroup(2, g.lightNearGroup, [SLOT_NEAR_LIGHT * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(this._nearLightXY / 4, this._nearLightXY / 4, this._nearLightZ / 4);
      pass.end();
    }
    if (tsSlot) {
      tsSlot.mask |= 1 << 7;
    }
  }

  private _encodeLightPassSplit(
    enc: GPUCommandEncoder,
    sharedGroup: GPUBindGroup,
    bakeMaterialGroup: GPUBindGroup,
    pipelines: CloudVolumeCachePipelines,
    genIndex: 0 | 1,
    frame: GnomonicTangentFrame,
    camera: UnifiedCloudFrameCamera,
    lightDir: Vec3Tuple,
    sunElevRad: number,
    settings: UnifiedCloudSettings,
    hasSceneDepth: boolean,
    timestampMs: number,
    bakeFar: boolean,
    tsSlot?: { querySet: GPUQuerySet; mask: number }
  ): void {
    const g = this._gens![genIndex];
    const slot = bakeFar ? SLOT_FAR_LIGHT : SLOT_NEAR_LIGHT;
    const xy = bakeFar ? V2_FAR_LIGHT_XY : this._nearLightXY;
    const z = bakeFar ? V2_FAR_LIGHT_Z : this._nearLightZ;
    this._packParamsInto(
      this._bakeF32,
      this._bakeU32,
      slot,
      frame,
      camera,
      lightDir,
      sunElevRad,
      settings,
      hasSceneDepth,
      timestampMs,
      0,
      xy,
      bakeFar ? 1 : 0
    );
    this.device.queue.writeBuffer(this._bakeParamsBuf, 0, this._bakeBytes);

    const pass = enc.beginComputePass({
      label: bakeFar ? `ucV2FarLightBake_g${genIndex}` : `ucV2NearLightBake_g${genIndex}`,
      ...(tsSlot
        ? {
            timestampWrites: {
              querySet: tsSlot.querySet,
              beginningOfPassWriteIndex: 14,
              endOfPassWriteIndex: 15,
            },
          }
        : {}),
    });
    pass.setBindGroup(0, sharedGroup);
    pass.setBindGroup(1, bakeMaterialGroup);
    pass.setPipeline(pipelines.v2LightBakePipeline);
    pass.setBindGroup(2, bakeFar ? g.lightFarGroup : g.lightNearGroup, [slot * V2_PARAMS_BYTES]);
    pass.dispatchWorkgroups(xy / 4, xy / 4, z / 4);
    pass.end();
    if (tsSlot) {
      tsSlot.mask |= 1 << 7;
    }
  }

  private _encodeStagingStep(
    enc: GPUCommandEncoder,
    sharedGroup: GPUBindGroup,
    bakeMaterialGroup: GPUBindGroup,
    pipelines: CloudVolumeCachePipelines,
    job: StagingJob,
    camera: UnifiedCloudFrameCamera,
    lightDir: Vec3Tuple,
    sunElevRad: number,
    settings: UnifiedCloudSettings,
    hasSceneDepth: boolean,
    timestampMs: number,
    tsSlot?: { querySet: GPUQuerySet; mask: number }
  ): boolean {
    const g = this._gens![job.generation];
    const isLow = settings.quality === 'low';
    const fieldStripeY = isLow ? 8 : 24;
    const lightStripeY = isLow ? 16 : 40;

    const pass = enc.beginComputePass({
      label: `ucV2Staging_${job.stage}_g${job.generation}`,
      ...(tsSlot
        ? {
            timestampWrites: {
              querySet: tsSlot.querySet,
              beginningOfPassWriteIndex: 14,
              endOfPassWriteIndex: 15,
            },
          }
        : {}),
    });
    pass.setBindGroup(0, sharedGroup);
    pass.setBindGroup(1, bakeMaterialGroup);

    const pack = (slot: number, offY: number, cntY: number, isFar: 0 | 1): void =>
      this._packParamsInto(
        this._bakeF32,
        this._bakeU32,
        slot,
        job.frame,
        camera,
        lightDir,
        sunElevRad,
        settings,
        hasSceneDepth,
        timestampMs,
        offY,
        cntY,
        isFar
      );

    if (job.stage === 'column') {
      pack(SLOT_COLUMN, 0, V2_COLUMN_XY, 0);
      this.device.queue.writeBuffer(this._bakeParamsBuf, 0, this._bakeBytes);
      pass.setPipeline(pipelines.v2ColumnBakePipeline);
      pass.setBindGroup(2, g.colFieldNearGroup, [SLOT_COLUMN * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_COLUMN_XY / 8, V2_COLUMN_XY / 8, 1);
      job.stage = 'nearField';
      job.cursorY = 0;
    } else if (job.stage === 'nearField') {
      const cnt = Math.min(fieldStripeY, V2_NEAR_XY - job.cursorY);
      pack(SLOT_NEAR_FIELD, job.cursorY, cnt, 0);
      this.device.queue.writeBuffer(this._bakeParamsBuf, 0, this._bakeBytes);
      pass.setPipeline(pipelines.v2FieldBakePipeline);
      pass.setBindGroup(2, g.colFieldNearGroup, [SLOT_NEAR_FIELD * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_NEAR_XY / 4, Math.ceil(cnt / 4), V2_NEAR_Z / 4);
      job.cursorY += cnt;
      if (job.cursorY >= V2_NEAR_XY) {
        job.stage = 'farField';
        job.cursorY = 0;
      }
    } else if (job.stage === 'farField') {
      const cnt = Math.min(fieldStripeY, V2_FAR_XY - job.cursorY);
      pack(SLOT_FAR_FIELD, job.cursorY, cnt, 1);
      this.device.queue.writeBuffer(this._bakeParamsBuf, 0, this._bakeBytes);
      pass.setPipeline(pipelines.v2FieldBakePipeline);
      pass.setBindGroup(2, g.colFieldFarGroup, [SLOT_FAR_FIELD * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_FAR_XY / 4, Math.ceil(cnt / 4), V2_FAR_Z / 4);
      job.cursorY += cnt;
      if (job.cursorY >= V2_FAR_XY) {
        job.stage = 'bricks';
        job.cursorY = 0;
      }
    } else if (job.stage === 'bricks') {
      pack(SLOT_NEAR_BRICK, 0, V2_NEAR_BY, 0);
      pack(SLOT_FAR_BRICK, 0, V2_FAR_BY, 1);
      this.device.queue.writeBuffer(this._bakeParamsBuf, 0, this._bakeBytes);
      pass.setPipeline(pipelines.v2BrickReducePipeline);
      pass.setBindGroup(2, g.brickNearGroup, [SLOT_NEAR_BRICK * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_NEAR_BX, V2_NEAR_BY, V2_NEAR_BZ);
      pass.setBindGroup(2, g.brickFarGroup, [SLOT_FAR_BRICK * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_FAR_BX, V2_FAR_BY, V2_FAR_BZ);
      pass.setPipeline(pipelines.v2BrickDilatePipeline);
      pass.setBindGroup(2, g.brickNearGroup, [SLOT_NEAR_BRICK * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(
        Math.ceil(V2_NEAR_BX / 4),
        Math.ceil(V2_NEAR_BY / 4),
        Math.ceil(V2_NEAR_BZ / 2)
      );
      pass.setBindGroup(2, g.brickFarGroup, [SLOT_FAR_BRICK * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(Math.ceil(V2_FAR_BX / 4), Math.ceil(V2_FAR_BY / 4), Math.ceil(V2_FAR_BZ / 2));
      job.stage = 'farLight';
      job.cursorY = 0;
    } else if (job.stage === 'farLight') {
      const cnt = Math.min(lightStripeY, V2_FAR_LIGHT_XY - job.cursorY);
      pack(SLOT_FAR_LIGHT, job.cursorY, cnt, 1);
      this.device.queue.writeBuffer(this._bakeParamsBuf, 0, this._bakeBytes);
      pass.setPipeline(pipelines.v2LightBakePipeline);
      pass.setBindGroup(2, g.lightFarGroup, [SLOT_FAR_LIGHT * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(V2_FAR_LIGHT_XY / 4, Math.ceil(cnt / 4), V2_FAR_LIGHT_Z / 4);
      job.cursorY += cnt;
      if (job.cursorY >= V2_FAR_LIGHT_XY) {
        job.stage = 'nearLight';
        job.cursorY = 0;
      }
    } else if (job.stage === 'nearLight') {
      const cnt = Math.min(lightStripeY, this._nearLightXY - job.cursorY);
      pack(SLOT_NEAR_LIGHT, job.cursorY, cnt, 0);
      this.device.queue.writeBuffer(this._bakeParamsBuf, 0, this._bakeBytes);
      pass.setPipeline(pipelines.v2LightBakePipeline);
      pass.setBindGroup(2, g.lightNearGroup, [SLOT_NEAR_LIGHT * V2_PARAMS_BYTES]);
      pass.dispatchWorkgroups(this._nearLightXY / 4, Math.ceil(cnt / 4), this._nearLightZ / 4);
      job.cursorY += cnt;
      if (job.cursorY >= this._nearLightXY) {
        job.stage = 'idle';
        job.cursorY = 0;
      }
    }

    pass.end();
    if (tsSlot) {
      tsSlot.mask |= 1 << 7;
    }
    return true;
  }
}
