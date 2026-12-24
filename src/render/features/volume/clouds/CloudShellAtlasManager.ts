/**
 * Scene-Worker 2-slot 2048^2 RGBA8 texture-array manager for WMO mid/high curved-shell cloud atlases.
 *
 * - Offloads PNG fetch and non-premultiplied RGBA8 decode to Resource Worker via `ResourceClient.image()`.
 * - Deduplicates shared atlases across mid (CM) and high (CH) layers (default `synopticMid` + `cirrusJet`
 *   loads only one 4.1 MB `ue59_synoptic_2048.png` into slot 0 and shares it across both layers).
 * - Generates complete 12-level mipmaps inside Scene Worker's sole `GPUCommandEncoder` (zero independent
 *   `queue.submit`) and marks slots ready strictly after native submission acceptance.
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ResourceClient, ResourceOperation } from '../../../resources/ResourceClient.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import { cloudNoiseMipDims } from '../../../../shared/volume/CloudNoise.js';
import {
  cloudShellAtlasCatalog,
  highCloudSpecies,
  midCloudSpecies,
  type CloudShellAtlasId,
} from '../../../../shared/volume/CloudShellCatalog.js';
import type { CloudConfiguration } from '../../../../shared/volume/Clouds.js';
import cloudNoiseBakeCode from './shaders/cloudNoiseBake.wgsl';

const ATLAS_SIZE = 2048;
const ATLAS_SLOTS = 2;
const ATLAS_MIP_DIMS = cloudNoiseMipDims(ATLAS_SIZE);

interface SlotState {
  atlasId: CloudShellAtlasId | undefined;
  ready: boolean;
  needsMip: boolean;
  mipEncoded: boolean;
  pendingId: CloudShellAtlasId | undefined;
  pendingOp: ResourceOperation<ImageBitmap> | undefined;
  failedKey: string | undefined;
}

export interface CloudShellSlotResolution {
  readonly midReadySlot: 0 | 1 | undefined;
  readonly highReadySlot: 0 | 1 | undefined;
}

function defaultCloudAtlasBaseUrl(): string {
  try {
    return new URL('../assets/clouds/', import.meta.url).href;
  } catch {
    return 'assets/clouds/';
  }
}

export class CloudShellAtlasManager {
  private readonly _backend: WebGPUBackend;
  private readonly _resources: ResourceClient;
  private readonly _texture: GPUTexture;
  private readonly _view: GPUTextureView;
  private readonly _mipLayerViews: readonly (readonly GPUTextureView[])[];
  private readonly _slots: readonly [SlotState, SlotState];

  private _mipModule: ShaderModuleHandle | undefined;
  private _mipPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _mipLayout: BindGroupLayoutRecord | undefined;
  private _mipGroups: readonly (readonly BindGroupRecord[])[] | undefined;
  private _mipPipeReady: Promise<void> | undefined;
  private _destroyed = false;

  constructor(backend: WebGPUBackend, resources: ResourceClient) {
    this._backend = backend;
    this._resources = resources;
    this._texture = backend.createTextureResource({
      label: 'MapZeta cloud shell atlas array 2048x2',
      size: [ATLAS_SIZE, ATLAS_SIZE, ATLAS_SLOTS],
      dimension: '2d',
      mipLevelCount: ATLAS_MIP_DIMS.length,
      format: 'rgba8unorm',
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this._view = backend.createTextureView(this._texture, {
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: ATLAS_SLOTS,
    });
    const perSlotViews: GPUTextureView[][] = [];
    for (let slot = 0; slot < ATLAS_SLOTS; slot++) {
      const views: GPUTextureView[] = [];
      for (let level = 0; level < ATLAS_MIP_DIMS.length; level++) {
        views.push(
          backend.createTextureView(this._texture, {
            dimension: '2d',
            baseArrayLayer: slot,
            arrayLayerCount: 1,
            baseMipLevel: level,
            mipLevelCount: 1,
          })
        );
      }
      perSlotViews.push(views);
    }
    this._mipLayerViews = perSlotViews;
    this._slots = [
      {
        atlasId: undefined,
        ready: false,
        needsMip: false,
        mipEncoded: false,
        pendingId: undefined,
        pendingOp: undefined,
        failedKey: undefined,
      },
      {
        atlasId: undefined,
        ready: false,
        needsMip: false,
        mipEncoded: false,
        pendingId: undefined,
        pendingOp: undefined,
        failedKey: undefined,
      },
    ];
  }

  /** Stable 2-layer 2D-array texture view safe to bind once at pipeline prepare time. */
  get arrayView(): GPUTextureView {
    return this._view;
  }

  /**
   * Ensure required mid/high cloud atlases are requested via Resource Worker and return
   * the currently ready GPU array slot for each active layer (`undefined` while streaming).
   */
  syncForConfiguration(configuration: CloudConfiguration): CloudShellSlotResolution {
    if (this._destroyed || !configuration.enabled) {
      return { midReadySlot: undefined, highReadySlot: undefined };
    }
    const wantMid = configuration.midLayer.enabled && configuration.midLayer.coverage > 0.002 && configuration.midLayer.density > 0.002;
    const wantHigh = configuration.highLayer.enabled && configuration.highLayer.coverage > 0.002 && configuration.highLayer.density > 0.002;
    if (!wantMid && !wantHigh) {
      return { midReadySlot: undefined, highReadySlot: undefined };
    }

    const baseUrl = configuration.assetBaseUrl ?? defaultCloudAtlasBaseUrl();
    const midAtlasId = wantMid ? midCloudSpecies[configuration.midLayer.type].atlasId : undefined;
    const highAtlasId = wantHigh ? highCloudSpecies[configuration.highLayer.type].atlasId : undefined;

    // Deduplicate when both mid and high layers share the exact same atlas (default `synoptic`).
    if (midAtlasId !== undefined && highAtlasId === midAtlasId) {
      const slot = this._requestAtlasIntoSlot(0, midAtlasId, baseUrl);
      return { midReadySlot: slot, highReadySlot: slot };
    }

    let midReadySlot: 0 | 1 | undefined;
    let highReadySlot: 0 | 1 | undefined;
    if (midAtlasId !== undefined) {
      // Reuse slot 1 if it already holds `midAtlasId` (avoids reload on layer swap).
      if (this._slots[1].atlasId === midAtlasId && this._slots[1].ready) {
        midReadySlot = 1;
      } else {
        midReadySlot = this._requestAtlasIntoSlot(0, midAtlasId, baseUrl);
      }
    }
    if (highAtlasId !== undefined) {
      if (this._slots[0].atlasId === highAtlasId && this._slots[0].ready) {
        highReadySlot = 0;
      } else {
        const targetSlot: 0 | 1 = midAtlasId === undefined ? 0 : 1;
        highReadySlot = this._requestAtlasIntoSlot(targetSlot, highAtlasId, baseUrl);
      }
    }
    return { midReadySlot, highReadySlot };
  }

  /** Encode pending 12-level atlas mipmap generation inside Scene Worker's sole GPUCommandEncoder. */
  beginFrame(encoder: GPUCommandEncoder): void {
    if (this._destroyed || this._mipPipe?.pipeline === undefined || this._mipGroups === undefined) {
      return;
    }
    for (let slot = 0; slot < ATLAS_SLOTS; slot++) {
      const st = this._slots[slot]!;
      if (!st.needsMip) {
        continue;
      }
      const groups = this._mipGroups[slot]!;
      const pass = encoder.beginComputePass({ label: `MapZeta cloud shell atlas mip slot${slot}` });
      pass.setPipeline(this._mipPipe.pipeline);
      for (let level = 1; level < ATLAS_MIP_DIMS.length; level++) {
        pass.setBindGroup(0, groups[level - 1]!.bindGroup!);
        const wg = Math.max(1, Math.ceil(ATLAS_MIP_DIMS[level]! / 8));
        pass.dispatchWorkgroups(wg, wg, 1);
      }
      pass.end();
      st.mipEncoded = true;
    }
  }

  /** Mark mipmapped atlas slots ready strictly after native queue.submit acceptance. */
  endFrame(accepted: boolean): void {
    for (let slot = 0; slot < ATLAS_SLOTS; slot++) {
      const st = this._slots[slot]!;
      if (st.mipEncoded) {
        st.mipEncoded = false;
        if (accepted) {
          st.needsMip = false;
          st.ready = true;
        }
      }
    }
  }

  cancelPending(): void {
    for (const st of this._slots) {
      st.pendingOp?.cancel();
      st.pendingOp = undefined;
      st.pendingId = undefined;
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.cancelPending();
    const b = this._backend;
    if (this._mipGroups !== undefined) {
      for (const slotGroups of this._mipGroups) {
        for (const g of slotGroups) {
          b.bindGroups.release(g);
          if (b.bindGroups.getReferenceCount(g.key) === 0) {
            b.bindGroups.invalidate(g.key);
          }
        }
      }
      this._mipGroups = undefined;
    }
    if (this._mipPipe !== undefined) {
      b.pipelineCompiler.release(this._mipPipe);
      this._mipPipe = undefined;
    }
    if (this._mipModule !== undefined) {
      b.shaderCompiler.release(this._mipModule);
      this._mipModule = undefined;
    }
    if (!b.destroyed) {
      b.releaseTextureResource(this._texture);
    }
  }

  private _requestAtlasIntoSlot(
    slot: 0 | 1,
    atlasId: CloudShellAtlasId,
    baseUrl: string
  ): 0 | 1 | undefined {
    const st = this._slots[slot];
    if (st.atlasId === atlasId && st.ready) {
      return slot;
    }
    const failKey = `${baseUrl}|${atlasId}`;
    if (st.pendingId === atlasId || st.failedKey === failKey) {
      return undefined;
    }
    if (st.atlasId === atlasId && st.needsMip) {
      this._ensureMipPipeline();
      return undefined;
    }

    st.pendingOp?.cancel();
    st.pendingOp = undefined;
    st.pendingId = atlasId;
    st.failedKey = undefined;
    this._ensureMipPipeline();

    const fileName = cloudShellAtlasCatalog[atlasId].fileName;
    let url: string;
    try {
      url = new URL(fileName, baseUrl).href;
    } catch {
      st.pendingId = undefined;
      st.failedKey = failKey;
      return undefined;
    }

    let op: ResourceOperation<ImageBitmap>;
    try {
      op = this._resources.image({
        url,
        flipY: false,
        premultiplyAlpha: false,
        skipColorSpaceConversion: true,
        shareKey: `mapzeta:cloudShellAtlas:${atlasId}`,
      });
    } catch {
      st.pendingId = undefined;
      st.failedKey = failKey;
      return undefined;
    }
    st.pendingOp = op;

    void op.promise.then(
      (bitmap) => {
        try {
          if (this._destroyed || this._backend.destroyed || st.pendingOp !== op) {
            return;
          }
          st.pendingOp = undefined;
          st.pendingId = undefined;
          if (bitmap.width !== ATLAS_SIZE || bitmap.height !== ATLAS_SIZE) {
            st.failedKey = failKey;
            return;
          }
          this._backend.device.queue.copyExternalImageToTexture(
            { source: bitmap, flipY: false },
            { texture: this._texture, mipLevel: 0, origin: [0, 0, slot], premultipliedAlpha: false },
            [ATLAS_SIZE, ATLAS_SIZE]
          );
          st.atlasId = atlasId;
          st.ready = false;
          st.needsMip = true;
          st.mipEncoded = false;
        } finally {
          bitmap.close();
        }
      },
      () => {
        if (st.pendingOp === op) {
          st.pendingOp = undefined;
          st.pendingId = undefined;
          st.failedKey = failKey;
        }
      }
    );

    return undefined;
  }

  private _ensureMipPipeline(): void {
    if (this._mipPipe !== undefined || this._mipPipeReady !== undefined || this._destroyed) {
      return;
    }
    this._mipPipeReady = this._buildMipPipeline().catch(() => {
      this._mipPipeReady = undefined;
    });
  }

  private async _buildMipPipeline(): Promise<void> {
    const b = this._backend;
    const CS = GPUShaderStage.COMPUTE;
    const source = await createShaderSource({
      id: 'mapzeta/clouds/shellAtlasMip2d',
      stage: 'compute',
      code: cloudNoiseBakeCode,
      entryPoints: ['lcMipDownsample2dMain'],
    });
    const mod = await b.shaderCompiler.acquireModule({ source });
    if (this._destroyed) {
      b.shaderCompiler.release(mod);
      return;
    }
    const [emptyLayout, mipLayout] = await Promise.all([
      b.bindGroupLayouts.getOrCreate({ entries: [] }),
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 2, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba8unorm', viewDimension: '2d' } },
          { binding: 3, visibility: CS, texture: { sampleType: 'float', viewDimension: '2d' } },
        ],
      }),
    ]);
    const pl = await b.pipelineLayouts.getOrCreate([mipLayout, emptyLayout, emptyLayout, emptyLayout]);
    const pipe = await b.pipelineCompiler.acquireCompute({
      layout: pl,
      compute: { module: mod, entryPoint: 'lcMipDownsample2dMain' },
    });
    if (this._destroyed) {
      b.pipelineCompiler.release(pipe);
      b.shaderCompiler.release(mod);
      return;
    }

    const slotGroups: BindGroupRecord[][] = [];
    for (let slot = 0; slot < ATLAS_SLOTS; slot++) {
      const views = this._mipLayerViews[slot]!;
      const groups: BindGroupRecord[] = [];
      for (let level = 1; level < ATLAS_MIP_DIMS.length; level++) {
        groups.push(
          await b.bindGroups.getOrCreate({
            layout: mipLayout,
            bindings: [
              { binding: 2, resource: b.resources.get(views[level]!) },
              { binding: 3, resource: b.resources.get(views[level - 1]!) },
            ],
          })
        );
      }
      slotGroups.push(groups);
    }
    if (this._destroyed) {
      for (const gs of slotGroups) {
        for (const g of gs) {
          b.bindGroups.release(g);
        }
      }
      b.pipelineCompiler.release(pipe);
      b.shaderCompiler.release(mod);
      return;
    }
    this._mipModule = mod;
    this._mipLayout = mipLayout;
    this._mipPipe = pipe;
    this._mipGroups = slotGroups;
  }
}
