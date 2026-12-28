import type { BoundingSphere } from '@cesium/core';
import type { WebGPUBackend } from '../../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../../gpu/buffers/GpuBufferManager.js';
import type { BindGroupLayoutRecord } from '../../../../gpu/shaders/BindGroupLayoutCache.js';
import type { ResourceClient } from '../../../../resources/ResourceClient.js';
import {
  NANITE_PBR_MATERIAL_FLAG_ACTIVE,
  NANITE_PBR_MATERIAL_FLAG_ALPHA_MASK,
  NANITE_PBR_MATERIAL_FLAG_BC5_NORMAL,
  NANITE_PBR_MATERIAL_FLAG_DOUBLE_SIDED,
  NANITE_PBR_MATERIAL_FLAG_HAS_ALBEDO,
  NANITE_PBR_MATERIAL_FLAG_HAS_ARM,
  NANITE_PBR_MATERIAL_FLAG_HAS_NORMAL,
  NANITE_PBR_MATERIAL_FLAG_NTC_OWNED,
  NANITE_PBR_MATERIAL_FLAG_SVT_OWNED,
  NANITE_PBR_MAX_MATERIALS,
  type NanitePbrTextureDiagnostics,
  type NaniteSvtControlOptions,
} from '../../../../../shared/nanite/NanitePbrMaterial.js';
import { SVT_TAIL_DIM, type SvtTailDimension } from '../../../../../shared/textures/SvtTypes.js';
import { NaniteDownloadMonitor } from './NaniteDownloadMonitor.js';
import { NtcTextureBank } from '../../../../gpu/textures/NtcTextureBank.js';
import { NTC_DECODE_TILE_SIZE, NtcGpuDecoder } from '../../../../gpu/codecs/ntc/NtcGpuDecoder.js';
import { NaniteSvtBank, type NaniteSvtPoolFormat } from './svt/NaniteSvtBank.js';
import { buildNaniteTextureDiagnostics } from './NaniteTextureDiagnostics.js';
import { NaniteTextureFetcher } from './NaniteTextureFetcher.js';
import {
  promoteMaterial,
  upgradeSvtNtcHighResLatents,
  type NaniteTexturePromoteContext,
  type PendingNtcDecodeJob,
} from './NaniteTexturePromoter.js';
import {
  createMaterialEntry,
  pickSvtVirtualDimension,
  resolveConcurrentSvtDowngrade,
  resolveMaterialBackendPlan,
  resolveSvtTileUrlTemplate,
  type NanitePbrMaterialHandle,
  type NanitePbrMaterialRegistration,
} from './NaniteTextureRouting.js';
import {
  DEMOTE_HYSTERESIS_FACTOR,
  DEMOTE_HYSTERESIS_MS,
  INITIAL_ARRAY_DIMENSION,
  INITIAL_LAYER_CAPACITY,
  MAX_CONCURRENT_PROMOTIONS_LARGE,
  MAX_CONCURRENT_PROMOTIONS_SMALL,
  PROMOTE_HYSTERESIS_FACTOR,
  SHRINK_CAMERA_IDLE_MS,
  STREAM_EVAL_INTERVAL_MS,
  advanceMaterialMipFade,
  computeRequiredTexels,
  createStreamingEvalScratch,
  dimensionForRequiredTexels,
  evaluateMaterialStreamingDemand,
  pickNextUpgradeDimension,
  type FrustumPlane,
  type MaterialLocalBox,
  type NanitePbrMaterialEntry,
} from './NaniteTextureStreamingMath.js';
import { loadInitialResidentTail } from './NaniteTextureTailLoader.js';
import { NaniteWholeMipArray, type PendingPromotionUpload } from './NaniteWholeMipArray.js';

export { computeRequiredTexels, dimensionForRequiredTexels, type FrustumPlane, type MaterialLocalBox };
export type { NanitePbrMaterialHandle, NanitePbrMaterialRegistration };

const STAGE_VERTEX = 1;
const STAGE_FRAGMENT = 2;
const MATERIAL_RECORD_FLOATS = 16;
const MATERIAL_TABLE_BYTES = NANITE_PBR_MAX_MATERIALS * MATERIAL_RECORD_FLOATS * 4;
const NTC_DECODE_TILES_PER_FRAME = 2;

interface StagedNtcDecodeAdvance {
  readonly job: PendingNtcDecodeJob;
  readonly prevTileX: number;
  readonly prevTileY: number;
  readonly completed: boolean;
}

/**
 * Scene-Worker GPU owner for unified Nanite PBR textures and material uniforms.
 * Occupies only @group(3) (1 uniform buffer + 1 anisotropic sampler + 3 texture_2d_array views, 0 storage buffers),
 * supports direct BC7/BC5 DDS block upload and standard JPG/PNG/WebP RGBA8 fallback with GPU mipmaps,
 * and promotes resident 512px tails progressively up to 4K via zero-white-model atomic swaps.
 */
export class NaniteTextureBank {
  readonly bindGroupLayout: BindGroupLayoutRecord;
  readonly ntcBank: NtcTextureBank;

  private readonly _materialUniformBacking: ManagedBufferBacking;
  private readonly _materialBuffer: GPUBuffer;
  private readonly _materialFloats = new Float32Array(NANITE_PBR_MAX_MATERIALS * MATERIAL_RECORD_FLOATS);
  private readonly _materialWords = new Uint32Array(this._materialFloats.buffer);
  private readonly _array: NaniteWholeMipArray;
  private readonly _downloadMonitor = new NaniteDownloadMonitor();
  private readonly _fetcher: NaniteTextureFetcher;
  private readonly _promoteContext: NaniteTexturePromoteContext;

  private _ntcDecoder: NtcGpuDecoder | undefined;
  private _ntcDecoderPromise: Promise<NtcGpuDecoder> | undefined;
  private _ntcSampleCount = 0;
  private _ntcDecodeCount = 0;
  private readonly _ntcDecodeQueue: PendingNtcDecodeJob[] = [];
  private readonly _stagedNtcAdvances: StagedNtcDecodeAdvance[] = [];
  private _svtBank: NaniteSvtBank | undefined;
  private _svtBankPromise: Promise<NaniteSvtBank> | undefined;
  private _svtCount = 0;
  private _peakGpuTextureBytes = 0;
  private _peakCpuMemoryBytes = 0;

  private readonly _materials: (NanitePbrMaterialEntry | undefined)[] = new Array(NANITE_PBR_MAX_MATERIALS);
  private readonly _streamScratch = createStreamingEvalScratch();
  private _activeMaterialCount = 0;
  private _alphaMaskCount = 0;
  private _activePromotions = 0;
  private _largePromotionsInFlight = 0;
  private _lastStreamEvalMs = -1e9;
  private _lastFadeMs = -1;
  private _lastCamX = Number.NaN;
  private _lastCamY = Number.NaN;
  private _lastCamZ = Number.NaN;
  private _lastCamMoveMs = -1e9;
  private _promotionCount = 0;
  private _demotionCount = 0;
  private _materialUniformDirty = false;
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    bindGroupLayout: BindGroupLayoutRecord,
    ntcBank: NtcTextureBank,
    materialUniformBacking: ManagedBufferBacking,
    compressionMode: 'bc7-bc5' | 'rgba8'
  ) {
    this.bindGroupLayout = bindGroupLayout;
    this.ntcBank = ntcBank;
    this._materialUniformBacking = materialUniformBacking;
    this._materialBuffer = materialUniformBacking.resource.resource!;
    this._fetcher = new NaniteTextureFetcher(_resources, this._downloadMonitor, (hintName) =>
      this._resolveMaxMaterialDim(hintName)
    );
    this._array = new NaniteWholeMipArray(
      _backend,
      bindGroupLayout,
      this._materialBuffer,
      compressionMode,
      () => this._rewriteAllActiveUniforms()
    );
    this._promoteContext = {
      backend: this._backend,
      array: this._array,
      fetcher: this._fetcher,
      ntcBank: this.ntcBank,
      getSvtBank: () => this._svtBank,
      ensureNtcDecoder: () => this._ensureNtcDecoder(),
      isDestroyed: () => this._destroyed,
      writeAndFlushUniform: (entry) => {
        this._writeMaterialUniform(entry);
        this.flushUniforms();
      },
      onUpgradeSvtNtcHighRes: (entry) => {
        void upgradeSvtNtcHighResLatents(this._promoteContext, entry);
      },
      getNtcDecoder: () => this._ntcDecoder,
      enqueueNtcDecodeJob: (job) => {
        this._ntcDecodeQueue.push(job);
      },
      onPromotionStarted: (nextDim) => {
        this._activePromotions++;
        if (nextDim >= 2048) {
          this._largePromotionsInFlight++;
        }
      },
      onPromotionCompleted: () => {
        this._promotionCount++;
      },
      finishPromotionTracking: (nextDim) => {
        this._finishPromotionTracking(nextDim);
      },
    };
    this._backend.device.queue.writeBuffer(this._materialBuffer, 0, this._materialFloats);
  }

  static async create(backend: WebGPUBackend, resources: ResourceClient): Promise<NaniteTextureBank> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteTextureBank requires an initialized Backend buffer manager.');
    }
    const bindGroupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: STAGE_VERTEX | STAGE_FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 1, visibility: STAGE_FRAGMENT, sampler: { type: 'filtering' } },
        {
          binding: 2,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        {
          binding: 3,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        {
          binding: 4,
          visibility: STAGE_FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
      ],
    });
    const backing = manager.tryCreateBacking({
      label: 'nanite pbr material uniform table',
      size: MATERIAL_TABLE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    if ('reason' in backing) {
      throw new RangeError(`Nanite PBR material uniform backing rejected: ${backing.reason}`, {
        cause: backing,
      });
    }
    const initialMode: 'bc7-bc5' | 'rgba8' = backend.supportedTextureCompressions.bc ? 'bc7-bc5' : 'rgba8';
    const ntcBank = await NtcTextureBank.create(backend);
    return new NaniteTextureBank(backend, resources, bindGroupLayout, ntcBank, backing, initialMode);
  }

  get hasMaterials(): boolean {
    return this._activeMaterialCount > 0;
  }

  get hasAlphaMaskMaterials(): boolean {
    return this._alphaMaskCount > 0;
  }

  get hasStandardPbrMaterials(): boolean {
    return this._activeMaterialCount - this._svtCount - this._ntcSampleCount > 0;
  }

  get hasNtcSampleMaterials(): boolean {
    return this._ntcSampleCount > 0 && this.ntcBank.hasActiveMaterials;
  }

  get hasSvtMaterials(): boolean {
    return this._svtCount > 0 && this._svtBank !== undefined && this._svtBank.hasActiveMaterials;
  }

  get svtBank(): NaniteSvtBank | undefined {
    return this._svtBank;
  }

  ensureSvtBank(
    poolFormat: NaniteSvtPoolFormat = 'bc7-bc5',
    tailDim: SvtTailDimension = SVT_TAIL_DIM
  ): Promise<NaniteSvtBank> {
    const resolved: NaniteSvtPoolFormat =
      poolFormat === 'bc7-bc5' && this._backend.supportedTextureCompressions.bc ? 'bc7-bc5' : 'rgba8';
    if (this._svtBank !== undefined) {
      if (
        this._svtCount === 0 &&
        (this._svtBank.poolFormat !== resolved || this._svtBank.tailDimension !== tailDim)
      ) {
        this._svtBank.destroy();
        this._svtBank = undefined;
        this._svtBankPromise = undefined;
      } else {
        return Promise.resolve(this._svtBank);
      }
    }
    this._svtBankPromise ??= NaniteSvtBank.create(
      this._backend,
      this._resources,
      resolved,
      this._downloadMonitor,
      tailDim
    )
      .then((bank) => {
        if (this._destroyed) {
          bank.destroy();
          throw new Error('NaniteTextureBank destroyed while creating NaniteSvtBank.');
        }
        this._svtBank = bank;
        for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
          const existing = this._materials[s];
          if (existing?.alive && existing.ntcMode === 'sample') {
            bank.setExternalNtcOwner(s, true);
          }
        }
        bank.flushUniforms();
        return bank;
      })
      .catch((error) => {
        this._svtBankPromise = undefined;
        throw error;
      });
    return this._svtBankPromise;
  }

  configureSvt(options: NaniteSvtControlOptions): void {
    if (this._svtBank === undefined) {
      return;
    }
    if (options.clearPool) {
      this._svtBank.clearPhysicalPool();
    }
    this._svtBank.setOptions(options);
  }

  get bindGroup(): GPUBindGroup {
    return this._array.bindGroup;
  }

  get compressionMode(): 'bc7-bc5' | 'rgba8' {
    return this._array.compressionMode;
  }

  get arrayDimension(): number {
    return this._array.dimension;
  }

  /** Allocate a PBR material slot, ensure compatible array format/layers, and load its resident tail (zero white model). */
  async registerMaterial(registration: NanitePbrMaterialRegistration): Promise<NanitePbrMaterialHandle> {
    this._requireAlive();
    const slot = this._allocateSlot();
    if (slot < 0) {
      throw new RangeError(`NaniteTextureBank exceeded ${NANITE_PBR_MAX_MATERIALS} material slots.`);
    }

    const plan = resolveMaterialBackendPlan(registration, {
      bcSupported: this._backend.supportedTextureCompressions.bc,
      activeSvtBank: this._svtBank,
      activeSvtCount: this._svtCount,
      currentArrayMode: this._array.compressionMode,
      hasStandardPbrMaterials: this.hasStandardPbrMaterials,
    });

    if (plan.shouldSwitchEmptyArrayMode) {
      this._array.switchEmptyCompressionMode(plan.desiredArrayMode);
    }
    if (!plan.svtEnabled && plan.ntcMode !== 'sample' && slot >= this._array.layers) {
      this._array.cancelPendingResize();
      this._array.resizeSync(this._array.dimension, slot + 1);
    }

    const entry = createMaterialEntry(
      slot,
      registration,
      plan,
      this._backend.device.limits.maxTextureDimension2D
    );
    this._materials[slot] = entry;
    this._activeMaterialCount++;
    if (entry.alphaMask) {
      this._alphaMaskCount++;
    }

    if (plan.svtEnabled) {
      let svt: NaniteSvtBank;
      try {
        svt = await this.ensureSvtBank(plan.requestedSvtPoolFormat, plan.requestedSvtTailDim);
      } catch (error) {
        if (entry.alive) {
          entry.alive = false;
          this._materials[slot] = undefined;
          this._activeMaterialCount = Math.max(0, this._activeMaterialCount - 1);
          if (entry.alphaMask) {
            this._alphaMaskCount = Math.max(0, this._alphaMaskCount - 1);
          }
        }
        throw error;
      }
      if (this._destroyed || !entry.alive) {
        return { slot, name: entry.name };
      }
      if (svt.poolFormat !== plan.requestedSvtPoolFormat || svt.tailDimension !== plan.requestedSvtTailDim) {
        entry.svtEnabled = false;
        const downgrade = resolveConcurrentSvtDowngrade(
          registration,
          plan.hasBcSources,
          this._backend.supportedTextureCompressions.bc,
          this._activeMaterialCount - 1 - this._svtCount - this._ntcSampleCount,
          this._array.compressionMode
        );
        if (downgrade.shouldSwitchEmptyArrayMode) {
          this._array.switchEmptyCompressionMode(downgrade.fallbackMode);
        }
        entry.usesBcChannels = downgrade.usesBcChannels;
        if (slot >= this._array.layers) {
          this._array.cancelPendingResize();
          this._array.resizeSync(this._array.dimension, slot + 1);
        }
      } else {
        if (registration.svtHeatmapOverlay !== undefined) {
          svt.setOptions({ heatmapOverlay: registration.svtHeatmapOverlay });
        }
        this._svtCount++;
        svt.registerMaterial({
          slot,
          name: entry.name,
          sourceFormat: plan.svtSourceFormat,
          virtualDimension: pickSvtVirtualDimension(entry),
          baseColorFactor: entry.baseColorFactor,
          roughnessFactor: entry.roughnessFactor,
          metallicFactor: entry.metallicFactor,
          doubleSided: entry.doubleSided,
          alphaMask: entry.alphaMask,
          alphaCutoff: entry.alphaCutoff,
          texCoord: entry.texCoord,
          uvScaleOffset: entry.uvScaleOffset,
          tileUrlTemplate: resolveSvtTileUrlTemplate(entry),
          cacheBinding: entry.cacheBinding,
        });
      }
    } else if (plan.ntcMode === 'sample') {
      this._ntcSampleCount++;
      this.ntcBank.registerSlot({
        slot,
        baseColorFactor: entry.baseColorFactor,
        roughnessFactor: entry.roughnessFactor,
        metallicFactor: entry.metallicFactor,
        doubleSided: entry.doubleSided,
        alphaMask: entry.alphaMask,
        alphaCutoff: entry.alphaCutoff,
        texCoord: entry.texCoord,
        uvScaleOffset: entry.uvScaleOffset,
      });
      this.ntcBank.flushUniforms();
      this._svtBank?.setExternalNtcOwner(slot, true);
      this._svtBank?.flushUniforms();
    } else if (plan.ntcMode === 'decode') {
      this._ntcDecodeCount++;
    }
    this._writeMaterialUniform(entry);
    this.flushUniforms();

    const initialTarget = entry.streaming ? entry.initialMaxDimension : entry.targetMaxDimension;
    try {
      await loadInitialResidentTail(this._promoteContext, entry, initialTarget);
    } catch (error) {
      if (!entry.alive || this._destroyed) {
        return { slot, name: entry.name };
      }
      entry.loading = false;
      throw error;
    }
    return { slot, name: entry.name };
  }

  /**
   * Attach an ECEF world-space spatial region with its true world-meters-per-UV TexelFactor
   * and optional tight local AABB for exact millimeter surface distance evaluation.
   */
  attachMaterialBounds(
    handle: NanitePbrMaterialHandle,
    sphere: BoundingSphere,
    texelFactorWorld?: number,
    localBox?: MaterialLocalBox
  ): void {
    const entry = this._materials[handle.slot];
    if (entry !== undefined && entry.alive) {
      const tf = Math.max(1e-4, texelFactorWorld ?? sphere.radius * 2);
      entry.bounds.push({ sphere, texelFactor: tf, localBox });
      if (tf > entry.maxTexelFactor) {
        entry.maxTexelFactor = tf;
      }
    }
  }

  /** Remove and release a previously registered material slot. */
  releaseMaterial(handle: NanitePbrMaterialHandle): void {
    const entry = this._materials[handle.slot];
    if (entry === undefined || !entry.alive) {
      return;
    }
    entry.alive = false;
    entry.controller.abort();
    if (entry.svtEnabled) {
      this._svtCount = Math.max(0, this._svtCount - 1);
      this._svtBank?.unregisterMaterial(entry.slot);
      if (entry.ntcGpu !== undefined) {
        this._ntcDecoder?.destroyMaterialGpu(entry.ntcGpu);
        entry.ntcGpu = undefined;
      }
    } else if (entry.ntcMode === 'sample') {
      this._ntcSampleCount = Math.max(0, this._ntcSampleCount - 1);
      this.ntcBank.unregisterSlot(entry.slot);
      this.ntcBank.flushUniforms();
      this._svtBank?.setExternalNtcOwner(entry.slot, false);
      this._svtBank?.flushUniforms();
    } else if (entry.ntcMode === 'decode') {
      this._ntcDecodeCount = Math.max(0, this._ntcDecodeCount - 1);
      if (entry.ntcGpu !== undefined) {
        this._ntcDecoder?.destroyMaterialGpu(entry.ntcGpu);
        entry.ntcGpu = undefined;
      }
    }
    this._materials[handle.slot] = undefined;
    this._activeMaterialCount = Math.max(0, this._activeMaterialCount - 1);
    if (entry.alphaMask) {
      this._alphaMaskCount = Math.max(0, this._alphaMaskCount - 1);
    }
    const base = handle.slot * MATERIAL_RECORD_FLOATS;
    this._materialFloats.fill(0, base, base + MATERIAL_RECORD_FLOATS);
    this._materialUniformDirty = true;
    this.flushUniforms();

    if (this._activeMaterialCount === 0) {
      this._array.cancelPendingResize();
      this._array.clearUploadQueue();
      this._ntcDecodeQueue.length = 0;
      this._fetcher.resetCounters();
      this._promotionCount = 0;
      this._demotionCount = 0;
      this._peakGpuTextureBytes = 0;
      this._peakCpuMemoryBytes = 0;
      this._lastCamX = Number.NaN;
      this._lastCamY = Number.NaN;
      this._lastCamZ = Number.NaN;
      this._lastStreamEvalMs = 0;
      if (this._array.dimension > INITIAL_ARRAY_DIMENSION) {
        this._array.resizeSync(INITIAL_ARRAY_DIMENSION, INITIAL_LAYER_CAPACITY);
      }
    }
  }

  /**
   * Evaluate per-material screen-space texel density from camera pose and frustum planes,
   * trigger progressive 256/512 -> 1K -> 2K -> 4K upgrades when close, and demote + shrink
   * the GPU texture array to reclaim VRAM after hysteresis when pulled far away or off-screen.
   */
  updateStreaming(
    cameraPosWC: { readonly x: number; readonly y: number; readonly z: number },
    projectionY: number,
    viewportHeight: number,
    nowMs: number,
    frustumPlanes?: readonly FrustumPlane[]
  ): void {
    if (this._destroyed || this._activeMaterialCount === 0) {
      return;
    }
    if (nowMs - this._lastStreamEvalMs < STREAM_EVAL_INTERVAL_MS) {
      return;
    }
    this._lastStreamEvalMs = nowMs;

    if (
      !Number.isFinite(this._lastCamX) ||
      (cameraPosWC.x - this._lastCamX) ** 2 +
        (cameraPosWC.y - this._lastCamY) ** 2 +
        (cameraPosWC.z - this._lastCamZ) ** 2 >
        1e-4
    ) {
      this._lastCamX = cameraPosWC.x;
      this._lastCamY = cameraPosWC.y;
      this._lastCamZ = cameraPosWC.z;
      this._lastCamMoveMs = nowMs;
    }

    this._streamScratch.camPos.x = cameraPosWC.x;
    this._streamScratch.camPos.y = cameraPosWC.y;
    this._streamScratch.camPos.z = cameraPosWC.z;

    const candidates: { entry: NanitePbrMaterialEntry; priority: number; nextDim: number }[] = [];
    let anyLoading = false;
    let maxActiveResident = INITIAL_ARRAY_DIMENSION;

    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const entry = this._materials[s];
      if (entry === undefined || !entry.alive) {
        continue;
      }
      evaluateMaterialStreamingDemand(
        entry,
        cameraPosWC,
        projectionY,
        viewportHeight,
        frustumPlanes,
        this._streamScratch
      );

      if (entry.svtEnabled) {
        if (entry.loading) {
          anyLoading = true;
        }
        continue;
      }

      if (entry.loading) {
        anyLoading = true;
      } else if (entry.residentDimension > 0) {
        const shouldPromote =
          entry.desiredDimension > entry.residentDimension &&
          (!entry.streaming ||
            (entry.visible && entry.requiredTexels > entry.residentDimension * PROMOTE_HYSTERESIS_FACTOR));
        const shouldDemote =
          entry.desiredDimension < entry.residentDimension &&
          (!entry.visible || entry.requiredTexels < entry.residentDimension * DEMOTE_HYSTERESIS_FACTOR);
        if (shouldPromote) {
          entry.belowDesiredSinceMs = undefined;
          if (nowMs >= entry.promotionCooldownUntilMs) {
            const nextDim =
              entry.ntcMode === 'sample'
                ? entry.targetMaxDimension
                : pickNextUpgradeDimension(
                    entry.residentDimension,
                    entry.desiredDimension,
                    entry.targetMaxDimension
                  );
            if (nextDim > entry.residentDimension && nextDim < entry.failedPromotionMinDim) {
              candidates.push({ entry, priority: entry.requiredTexels, nextDim });
            }
          }
        } else if (shouldDemote) {
          if (entry.belowDesiredSinceMs === undefined) {
            entry.belowDesiredSinceMs = nowMs;
          } else if (nowMs - entry.belowDesiredSinceMs >= DEMOTE_HYSTERESIS_MS) {
            const minFloor =
              entry.ntcMode === 'sample'
                ? Math.max(
                    entry.initialMaxDimension,
                    entry.ntcHeader?.coarseMaxColorDim ?? entry.initialMaxDimension
                  )
                : entry.initialMaxDimension;
            const demotedDim = Math.max(minFloor, entry.desiredDimension);
            if (demotedDim < entry.residentDimension) {
              entry.residentDimension = demotedDim;
              entry.displayDimLog2 = Math.min(entry.displayDimLog2, Math.log2(Math.max(4, demotedDim)));
              entry.belowDesiredSinceMs = undefined;
              this._demotionCount++;
              if (entry.ntcMode === 'sample') {
                this.ntcBank.demoteSlotToCoarse(entry.slot);
                this.ntcBank.flushUniforms();
              } else if (
                entry.ntcMode === 'decode' &&
                entry.ntcGpu !== undefined &&
                demotedDim <= entry.ntcGpu.header.coarseMaxColorDim
              ) {
                this._ntcDecoder?.downgradeMaterialGpuToCoarse(entry.ntcGpu);
              }
              this._writeMaterialUniform(entry);
            }
          }
        } else {
          entry.belowDesiredSinceMs = undefined;
        }
      }

      if (entry.ntcMode !== 'sample') {
        const floorDim = Math.max(entry.initialMaxDimension, entry.residentDimension);
        if (floorDim > maxActiveResident) {
          maxActiveResident = floorDim;
        }
      }
    }

    this.flushUniforms();

    const cameraIdleForShrink =
      !this._array.hasFramePump || nowMs - this._lastCamMoveMs >= SHRINK_CAMERA_IDLE_MS;
    if (!anyLoading && this._activePromotions === 0 && cameraIdleForShrink) {
      if (this._ntcSampleCount > 0) {
        this.ntcBank.shrinkLatentArrayIfIdle();
      }
      if (
        !this._array.hasPendingUploads &&
        this._ntcDecodeQueue.length === 0 &&
        !this._array.hasPendingResize &&
        maxActiveResident < this._array.dimension
      ) {
        this._array.requestResize(maxActiveResident, this._array.layers);
      }
    }

    if (candidates.length === 0 || this._activePromotions >= MAX_CONCURRENT_PROMOTIONS_SMALL) {
      return;
    }
    candidates.sort((a, b) => b.priority - a.priority);
    for (const c of candidates) {
      const isLarge = c.nextDim >= 2048;
      if (this._activePromotions >= MAX_CONCURRENT_PROMOTIONS_SMALL) {
        break;
      }
      if (isLarge && this._largePromotionsInFlight >= MAX_CONCURRENT_PROMOTIONS_LARGE) {
        continue;
      }
      void promoteMaterial(this._promoteContext, c.entry, c.nextDim, nowMs);
    }
  }

  /** Time-sliced per-frame GPU texture upload & 3-frame staggered array resize pump. */
  pumpUploads(nowMs: number): void {
    if (this._destroyed) {
      return;
    }
    if (this._svtBank !== undefined && this._svtCount > 0) {
      this._svtBank.pumpPhysicalUploads(nowMs);
    }
    this._array.pumpUploads(nowMs, {
      onComplete: (job) => this._completeSlicedPromotion(job),
      onAborted: (nextDim) => this._finishPromotionTracking(nextDim),
    });
  }

  /**
   * Time-sliced GPU compute decoder pump for NVIDIA NTC Inference-on-Load streaming.
   * Decodes up to 2 512x512 tiles per frame directly from resident GPU latents
   * into the hardware PBR texture arrays with zero extra network traffic.
   */
  encodeNtcDecodes(encoder: GPUCommandEncoder): void {
    if (this._destroyed || this._ntcDecoder === undefined) {
      return;
    }
    this._ntcDecoder.resetFrameCursor();
    if (this._svtBank !== undefined && this._svtCount > 0) {
      this._svtBank.encodeNtcTileDecodes(encoder, this._ntcDecoder, false);
    }
    if (this._ntcDecodeQueue.length === 0 || this._array.hasPendingResize) {
      return;
    }
    let tilesDecoded = 0;

    while (this._ntcDecodeQueue.length > 0 && tilesDecoded < NTC_DECODE_TILES_PER_FRAME) {
      const job = this._ntcDecodeQueue[0]!;
      const entry = job.entry;
      if (!entry.alive || entry.controller.signal.aborted || entry.ntcGpu === undefined) {
        this._ntcDecodeQueue.shift();
        this._finishPromotionTracking(job.nextDim);
        continue;
      }

      if (job.nextDim > this._array.dimension) {
        const targetDim = Math.max(job.targetArrayDim, job.nextDim, this._array.dimension);
        this._array.requestResize(targetDim, this._array.layers);
        return;
      }

      const dstMipLevel = Math.round(Math.log2(this._array.dimension / job.nextDim));
      if (dstMipLevel < 0 || dstMipLevel >= this._array.albedoTexture.mipLevelCount) {
        this._ntcDecodeQueue.shift();
        this._completeNtcDecodePromotion(job);
        continue;
      }

      const tileW = Math.min(NTC_DECODE_TILE_SIZE, job.nextDim - job.tileX);
      const tileH = Math.min(NTC_DECODE_TILE_SIZE, job.nextDim - job.tileY);
      const ok = this._ntcDecoder.encodeDecodeTile(
        encoder,
        entry.ntcGpu,
        job.colorMipIndex,
        job.tileX,
        job.tileY,
        tileW,
        tileH,
        {
          albedoArray: this._array.albedoTexture,
          armArray: this._array.armTexture,
          normalArray: this._array.normalTexture,
          arrayLayer: entry.slot,
          dstMipLevel,
        }
      );
      if (!ok) {
        return;
      }
      tilesDecoded++;
      const prevTileX = job.tileX;
      const prevTileY = job.tileY;
      job.tileX += NTC_DECODE_TILE_SIZE;
      if (job.tileX >= job.nextDim) {
        job.tileX = 0;
        job.tileY += NTC_DECODE_TILE_SIZE;
      }
      const completed = job.tileY >= job.nextDim;
      if (completed) {
        this._ntcDecodeQueue.shift();
      }
      this._stagedNtcAdvances.push({ job, prevTileX, prevTileY, completed });
    }
  }

  /** Settle encoder-coupled NTC decode promotions and SVT feedback/tile transactions. */
  settle(submitted: boolean): void {
    this._svtBank?.settle(submitted);
    if (this._stagedNtcAdvances.length === 0) {
      return;
    }
    if (submitted && !this._destroyed) {
      for (const step of this._stagedNtcAdvances) {
        if (step.completed) {
          this._completeNtcDecodePromotion(step.job);
        }
      }
    } else {
      for (let i = this._stagedNtcAdvances.length - 1; i >= 0; i--) {
        const step = this._stagedNtcAdvances[i]!;
        step.job.tileX = step.prevTileX;
        step.job.tileY = step.prevTileY;
        if (step.completed) {
          if (!this._destroyed && step.job.entry.alive && !step.job.entry.controller.signal.aborted) {
            this._ntcDecodeQueue.unshift(step.job);
          } else {
            this._finishPromotionTracking(step.job.nextDim);
          }
        }
      }
    }
    this._stagedNtcAdvances.length = 0;
  }

  /** Advance continuous per-frame fractional MipFade (`FMipBiasFade`). */
  tickMipFade(nowMs: number): void {
    if (this._destroyed || this._activeMaterialCount === 0) {
      return;
    }
    const dtSec = this._lastFadeMs < 0 ? 0 : Math.min(0.1, Math.max(0, (nowMs - this._lastFadeMs) / 1000));
    this._lastFadeMs = nowMs;
    if (dtSec <= 0) {
      return;
    }
    let anyChanged = false;
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const entry = this._materials[s];
      if (entry === undefined || !entry.alive || entry.residentDimension <= 0) {
        continue;
      }
      if (advanceMaterialMipFade(entry, dtSec, nowMs)) {
        this._writeMaterialUniform(entry);
        anyChanged = true;
      }
    }
    if (anyChanged) {
      this.flushUniforms();
    }
  }

  /** Return the current GPU fractional minResidentMip written for a material slot (for tests/diagnostics). */
  getMaterialMinResidentMip(slot: number): number {
    if (slot < 0 || slot >= NANITE_PBR_MAX_MATERIALS) {
      return 0;
    }
    return this._materialFloats[slot * MATERIAL_RECORD_FLOATS + 6] ?? 0;
  }

  /** Upload any dirty material uniform records before the deferred resolve pass. */
  flushUniforms(): void {
    if (this._destroyed || !this._materialUniformDirty) {
      return;
    }
    this._backend.device.queue.writeBuffer(this._materialBuffer, 0, this._materialFloats);
    this._materialUniformDirty = false;
  }

  /** Return an explicit low-rate diagnostic snapshot for HUD & acceptance tests. */
  inspectDiagnostics(): NanitePbrTextureDiagnostics {
    const built = buildNaniteTextureDiagnostics({
      materials: this._materials,
      activeMaterialCount: this._activeMaterialCount,
      svtCount: this._svtCount,
      ntcSampleCount: this._ntcSampleCount,
      ntcDecodeCount: this._ntcDecodeCount,
      svtBank: this._svtBank,
      ntcBank: this.ntcBank,
      ntcDecoder: this._ntcDecoder,
      wholeMipArray: this._array,
      materialFloatsByteLength: this._materialFloats.byteLength,
      downloadMonitor: this._downloadMonitor,
      downloadedBytes: this._fetcher.downloadedBytes,
      cachedHits: this._fetcher.cachedHits,
      networkFetches: this._fetcher.networkFetches,
      promotionCount: this._promotionCount,
      demotionCount: this._demotionCount,
      activePromotions: this._activePromotions,
      prevPeakGpuTextureBytes: this._peakGpuTextureBytes,
      prevPeakCpuMemoryBytes: this._peakCpuMemoryBytes,
    });
    this._peakGpuTextureBytes = built.peakGpuTextureBytes;
    this._peakCpuMemoryBytes = built.peakCpuMemoryBytes;
    return built.diagnostics;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const entry = this._materials[s];
      if (entry !== undefined) {
        entry.alive = false;
        entry.controller.abort();
        if (entry.ntcGpu !== undefined) {
          this._ntcDecoder?.destroyMaterialGpu(entry.ntcGpu);
          entry.ntcGpu = undefined;
        }
        this._materials[s] = undefined;
      }
    }
    this._activeMaterialCount = 0;
    this._ntcSampleCount = 0;
    this._ntcDecodeCount = 0;
    this._ntcDecodeQueue.length = 0;
    this._ntcDecoder?.destroy();
    this._ntcDecoder = undefined;
    this._ntcDecoderPromise = undefined;
    this._svtBank?.destroy();
    this._svtBank = undefined;
    this._svtBankPromise = undefined;
    this._svtCount = 0;
    this.ntcBank.destroy();
    this._array.destroy();
    this._backend.buffers!.releaseBacking(this._materialUniformBacking);
  }

  private _completeNtcDecodePromotion(job: PendingNtcDecodeJob): void {
    const entry = job.entry;
    if (entry.alive && !this._destroyed) {
      const prevLog2 =
        entry.displayDimLog2 > 0
          ? entry.displayDimLog2
          : Math.log2(Math.max(4, entry.residentDimension || job.nextDim));
      entry.hasAlbedo = true;
      entry.hasArm = true;
      entry.hasNormal = true;
      entry.residentDimension = job.nextDim;
      entry.displayDimLog2 = Math.min(prevLog2, Math.log2(Math.max(4, job.nextDim)));
      entry.promotionFailureCount = 0;
      entry.promotionCooldownUntilMs = 0;
      entry.loading = false;
      this._promotionCount++;
      this._writeMaterialUniform(entry);
      this.flushUniforms();
    }
    this._finishPromotionTracking(job.nextDim);
  }

  private _finishPromotionTracking(dim: number): void {
    this._activePromotions = Math.max(0, this._activePromotions - 1);
    if (dim >= 2048) {
      this._largePromotionsInFlight = Math.max(0, this._largePromotionsInFlight - 1);
    }
  }

  private _completeSlicedPromotion(job: PendingPromotionUpload): void {
    const entry = job.entry;
    if (!this._destroyed && entry.alive) {
      const prevLog2 =
        entry.displayDimLog2 > 0
          ? entry.displayDimLog2
          : Math.log2(Math.max(4, entry.residentDimension || job.nextDim));
      entry.residentDimension = job.nextDim;
      entry.displayDimLog2 = Math.min(prevLog2, Math.log2(Math.max(4, job.nextDim)));
      entry.promotionFailureCount = 0;
      entry.promotionCooldownUntilMs = 0;
      entry.loading = false;
      this._promotionCount++;
      this._writeMaterialUniform(entry);
      this.flushUniforms();
    }
    this._finishPromotionTracking(job.nextDim);
  }

  private _resolveMaxMaterialDim(hintName?: string): number {
    let maxDim = 0;
    for (const m of this._materials) {
      if (m === undefined || !m.alive) {
        continue;
      }
      if (hintName !== undefined && m.name !== hintName && !hintName.startsWith(m.name)) {
        continue;
      }
      let mDim = m.targetMaxDimension;
      for (const mip of m.albedoMips) {
        if (mip.width > mDim) {
          mDim = mip.width;
        }
      }
      if (mDim > maxDim) {
        maxDim = mDim;
      }
    }
    return maxDim > 0 ? maxDim : 4096;
  }

  private _rewriteAllActiveUniforms(): void {
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      const entry = this._materials[s];
      if (entry !== undefined && entry.alive) {
        this._writeMaterialUniform(entry);
      }
    }
    this.flushUniforms();
  }

  private _writeMaterialUniform(entry: NanitePbrMaterialEntry): void {
    const base = entry.slot * MATERIAL_RECORD_FLOATS;
    const f = this._materialFloats;
    const w = this._materialWords;
    f[base] = entry.baseColorFactor[0];
    f[base + 1] = entry.baseColorFactor[1];
    f[base + 2] = entry.baseColorFactor[2];
    f[base + 3] = entry.baseColorFactor[3];

    const arrayLog2 = Math.log2(Math.max(4, this._array.dimension));
    const residentLog2 = Math.log2(Math.max(4, entry.residentDimension || 4));
    const effectiveLog2 =
      entry.displayDimLog2 > 0 ? Math.min(entry.displayDimLog2, residentLog2) : residentLog2;
    const minResidentMip = Math.max(0, arrayLog2 - effectiveLog2);
    f[base + 4] = entry.roughnessFactor;
    f[base + 5] = entry.metallicFactor;
    f[base + 6] = minResidentMip;
    f[base + 7] = this._array.dimension;

    f[base + 8] = entry.uvScaleOffset[0];
    f[base + 9] = entry.uvScaleOffset[1];
    f[base + 10] = entry.uvScaleOffset[2];
    f[base + 11] = entry.uvScaleOffset[3];

    let flags = entry.svtEnabled
      ? NANITE_PBR_MATERIAL_FLAG_SVT_OWNED
      : entry.ntcMode === 'sample'
        ? NANITE_PBR_MATERIAL_FLAG_NTC_OWNED
        : NANITE_PBR_MATERIAL_FLAG_ACTIVE;
    if (entry.hasAlbedo) {
      flags |= NANITE_PBR_MATERIAL_FLAG_HAS_ALBEDO;
    }
    if (entry.hasArm) {
      flags |= NANITE_PBR_MATERIAL_FLAG_HAS_ARM;
    }
    if (entry.hasNormal) {
      flags |= NANITE_PBR_MATERIAL_FLAG_HAS_NORMAL;
    }
    if (entry.usesBcChannels) {
      flags |= NANITE_PBR_MATERIAL_FLAG_BC5_NORMAL;
    }
    if (entry.doubleSided) {
      flags |= NANITE_PBR_MATERIAL_FLAG_DOUBLE_SIDED;
    }
    flags |= (entry.albedoTexCoord & 3) << 8;
    flags |= (entry.armTexCoord & 3) << 10;
    flags |= (entry.normalTexCoord & 3) << 12;
    if (entry.alphaMask) {
      flags |= NANITE_PBR_MATERIAL_FLAG_ALPHA_MASK;
      flags |= (Math.round(entry.alphaCutoff * 255) & 0xff) << 16;
    }

    w[base + 12] = entry.slot >>> 0;
    w[base + 13] = entry.slot >>> 0;
    w[base + 14] = entry.slot >>> 0;
    w[base + 15] = flags >>> 0;
    this._materialUniformDirty = true;
  }

  private _allocateSlot(): number {
    for (let s = 0; s < NANITE_PBR_MAX_MATERIALS; s++) {
      if (this._materials[s] === undefined) {
        return s;
      }
    }
    return -1;
  }

  private _ensureNtcDecoder(): Promise<NtcGpuDecoder> {
    if (this._ntcDecoder !== undefined) {
      return Promise.resolve(this._ntcDecoder);
    }
    this._ntcDecoderPromise ??= NtcGpuDecoder.create(this._backend)
      .then((dec) => {
        if (this._destroyed) {
          dec.destroy();
          throw new Error('NaniteTextureBank destroyed while initializing NtcGpuDecoder.');
        }
        this._ntcDecoder = dec;
        return dec;
      })
      .catch((error) => {
        this._ntcDecoderPromise = undefined;
        throw error;
      });
    return this._ntcDecoderPromise;
  }

  private _requireAlive(): void {
    if (this._destroyed) {
      throw new Error('NaniteTextureBank is destroyed.');
    }
  }
}
