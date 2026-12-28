import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ImageryCompositeFormat } from '../../globe/imagery/ImageryCompositeTargets.js';
import type { ReadyTileImageryComposite } from '../../globe/imagery/ImagerySurfaceDraw.js';
import blitShaderCode from './shaders/terrainImageryBlit.wgsl';

const INVALID_IMAGERY_LAYER = 0xffffffff;
const INITIAL_ATLAS_LAYERS = 64;
const MAX_ATLAS_LAYERS = 256;
const IDLE_RELEASE_FRAMES = 120;
const BLIT_UNIFORM_STRIDE = 256;
const BLIT_UNIFORM_SLICES = 20; // 10 mip slices for 256px + 10 mip slices for 512px

const USAGE_TEXTURE_BINDING = 0x04;
const USAGE_RENDER_ATTACHMENT = 0x10;
const USAGE_COPY_SRC = 0x01;
const USAGE_COPY_DST = 0x02;

interface AtlasLayerEntry {
  key: string;
  readonly layer: number;
  sourceTexture: GPUTexture | undefined;
  committedVersion: number;
  lastUsedFrame: number;
}

interface PendingTileUpload {
  readonly entry: AtlasLayerEntry;
  readonly composite: ReadyTileImageryComposite;
}

interface PendingGrowCopy {
  readonly srcTexture: GPUTexture;
  readonly layerCount: number;
  readonly texSize: number;
  readonly mipCount: number;
}

/**
 * Shared GPU `texture_2d_array` atlas + `tileSlot -> imageryLayer` lookup table allowing both
 * Route C (`TerrainNanitePipeline`) and Route B (`TerrainTinNanitePipeline`) to sample precomposited
 * multi-layer satellite imagery in a single indirect draw call with zero fallback to classic CPU draws.
 *
 * - Idle cost when no imagery is visible: `< 4 KiB` (1x1 transparent dummy array).
 * - Matching size/format tiles use pure hardware `copyTextureToTexture` (zero shader execution).
 * - Non-matching sizes (e.g. 64/128/192/320/384/448px) use a mip-preserving fullscreen triangle blit.
 */
export class TerrainImageryAtlas {
  readonly maxTileSlots: number;
  readonly groupLayout: BindGroupLayoutRecord;

  private readonly _backend: WebGPUBackend;
  private readonly _sampler: GPUSampler;
  private readonly _blitSampler: GPUSampler;
  private readonly _dummyTexture: GPUTexture;
  private readonly _dummyView: GPUTextureView;
  private readonly _slotMapBuffer: GPUBuffer;
  private readonly _slotMapScratch: Uint32Array<ArrayBuffer>;
  private readonly _committedSlotMap: Uint32Array<ArrayBuffer>;
  private readonly _blitUniformBuffer: GPUBuffer;
  private readonly _blitGroupLayout: BindGroupLayoutRecord;
  private readonly _blitVertModule: ShaderModuleHandle;
  private readonly _blitFragModule: ShaderModuleHandle;
  private readonly _blitPipelines = new Map<ImageryCompositeFormat, PipelineHandle<GPURenderPipeline>>();

  private _atlasTexture: GPUTexture | undefined;
  private _atlasView: GPUTextureView | undefined;
  private _atlasMipViews: GPUTextureView[][] = [];
  private _format: ImageryCompositeFormat = 'rgba8unorm';
  private _texSize = 0;
  private _mipCount = 0;
  private _capacity = 0;

  private readonly _byKey = new Map<string, AtlasLayerEntry>();
  private readonly _byLayer: (AtlasLayerEntry | undefined)[] = [];
  private readonly _freeLayers: number[] = [];
  private readonly _frameBindings: {
    readonly tileSlot: number;
    readonly tileKey: string;
    readonly composite: ReadyTileImageryComposite;
  }[] = [];
  private readonly _pendingUploads: PendingTileUpload[] = [];
  private readonly _encodedUploads: PendingTileUpload[] = [];
  private readonly _pendingReleaseTextures: GPUTexture[] = [];
  private _pendingGrowCopy: PendingGrowCopy | undefined;
  private _encodedGrowCopy: PendingGrowCopy | undefined;

  private _bindGroup: GPUBindGroup;
  private _bindGroupRevision = 1;
  private _slotMapDirty = true;
  private _frameCounter = 0;
  private _frameActiveCount = 0;
  private _idleFrames = 0;
  private _gpuBytes = 0;
  private _destroyed = false;

  private constructor(
    backend: WebGPUBackend,
    maxTileSlots: number,
    groupLayout: BindGroupLayoutRecord,
    blitGroupLayout: BindGroupLayoutRecord,
    blitVertModule: ShaderModuleHandle,
    blitFragModule: ShaderModuleHandle,
    blitRgba8: PipelineHandle<GPURenderPipeline>,
    blitRgba16f: PipelineHandle<GPURenderPipeline>
  ) {
    this._backend = backend;
    this.maxTileSlots = maxTileSlots;
    this.groupLayout = groupLayout;
    this._blitGroupLayout = blitGroupLayout;
    this._blitVertModule = blitVertModule;
    this._blitFragModule = blitFragModule;
    this._blitPipelines.set('rgba8unorm', blitRgba8);
    this._blitPipelines.set('rgba16float', blitRgba16f);

    this._sampler = backend.createSamplerResource({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
      maxAnisotropy: 4,
    });
    this._blitSampler = backend.createSamplerResource({
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      magFilter: 'linear',
      minFilter: 'linear',
      mipmapFilter: 'linear',
    });

    this._dummyTexture = backend.createTextureResource({
      label: 'terrainImageryAtlas.dummy',
      size: [1, 1, 1],
      mipLevelCount: 1,
      format: 'rgba8unorm',
      usage: USAGE_TEXTURE_BINDING | USAGE_COPY_DST,
    });
    backend.device.queue.writeTexture(
      { texture: this._dummyTexture },
      new Uint8Array([0, 0, 0, 0]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      [1, 1, 1]
    );
    this._dummyView = backend.createTextureView(this._dummyTexture, {
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: 1,
    });

    this._slotMapScratch = new Uint32Array(new ArrayBuffer(maxTileSlots * 4));
    this._slotMapScratch.fill(INVALID_IMAGERY_LAYER);
    this._committedSlotMap = new Uint32Array(new ArrayBuffer(maxTileSlots * 4));
    this._committedSlotMap.fill(INVALID_IMAGERY_LAYER);
    this._slotMapBuffer = backend.createBufferResource({
      label: 'terrainImageryAtlas.tileSlotMap',
      size: maxTileSlots * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    backend.device.queue.writeBuffer(this._slotMapBuffer, 0, this._slotMapScratch);

    const blitUniformData = new Float32Array(new ArrayBuffer(BLIT_UNIFORM_SLICES * BLIT_UNIFORM_STRIDE));
    for (let m = 0; m < 10; m++) {
      blitUniformData[(m * BLIT_UNIFORM_STRIDE) / 4] = Math.max(1, 256 >> m);
      blitUniformData[((10 + m) * BLIT_UNIFORM_STRIDE) / 4] = Math.max(1, 512 >> m);
    }
    this._blitUniformBuffer = backend.createBufferResource({
      label: 'terrainImageryAtlas.blitUniforms',
      size: blitUniformData.byteLength,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    backend.device.queue.writeBuffer(this._blitUniformBuffer, 0, blitUniformData);

    this._bindGroup = this._createDisplayBindGroup(this._dummyView);
  }

  static async create(backend: WebGPUBackend, maxTileSlots = 512): Promise<TerrainImageryAtlas> {
    if (!Number.isInteger(maxTileSlots) || maxTileSlots < 4 || maxTileSlots > 4096) {
      throw new RangeError('TerrainImageryAtlas maxTileSlots must be in 4..4096.');
    }
    const groupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        {
          binding: 1,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'float', viewDimension: '2d-array' },
        },
        { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      ],
    });
    const blitGroupLayout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d' } },
        {
          binding: 2,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
        },
      ],
    });
    const emptyLayout = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const blitPipeLayout = await backend.pipelineLayouts.getOrCreate([
      blitGroupLayout,
      emptyLayout,
      emptyLayout,
      emptyLayout,
    ]);
    const [vertSource, fragSource] = await Promise.all([
      createShaderSource({
        id: 'terrainImageryAtlas.blit.vertex',
        stage: 'vertex',
        entryPoints: ['mainVert'],
        code: blitShaderCode,
      }),
      createShaderSource({
        id: 'terrainImageryAtlas.blit.fragment',
        stage: 'fragment',
        entryPoints: ['mainFrag'],
        code: blitShaderCode,
      }),
    ]);
    const blitVertModule = await backend.shaderCompiler.acquireModule({ source: vertSource });
    let blitFragModule: ShaderModuleHandle | undefined;
    let blitRgba8: PipelineHandle<GPURenderPipeline> | undefined;
    let blitRgba16f: PipelineHandle<GPURenderPipeline> | undefined;
    try {
      blitFragModule = await backend.shaderCompiler.acquireModule({ source: fragSource });
      const makePipeline = (format: ImageryCompositeFormat) =>
        backend.pipelineCompiler.acquireRender({
          layout: blitPipeLayout,
          vertex: { module: blitVertModule, entryPoint: 'mainVert', buffers: [] },
          fragment: { module: blitFragModule!, entryPoint: 'mainFrag', targets: [{ format }] },
          primitive: { topology: 'triangle-list', cullMode: 'none' },
        });
      [blitRgba8, blitRgba16f] = await Promise.all([makePipeline('rgba8unorm'), makePipeline('rgba16float')]);
      return new TerrainImageryAtlas(
        backend,
        maxTileSlots,
        groupLayout,
        blitGroupLayout,
        blitVertModule,
        blitFragModule,
        blitRgba8,
        blitRgba16f
      );
    } catch (error) {
      if (blitRgba8 !== undefined) {
        backend.pipelineCompiler.release(blitRgba8);
      }
      if (blitRgba16f !== undefined) {
        backend.pipelineCompiler.release(blitRgba16f);
      }
      if (blitFragModule !== undefined) {
        backend.shaderCompiler.release(blitFragModule);
      }
      backend.shaderCompiler.release(blitVertModule);
      throw error;
    }
  }

  get bindGroup(): GPUBindGroup {
    return this._bindGroup;
  }

  get bindGroupRevision(): number {
    return this._bindGroupRevision;
  }

  get hasActiveImagery(): boolean {
    return !this._destroyed && this._frameActiveCount > 0 && this._atlasTexture !== undefined;
  }

  get residentLayerCount(): number {
    return this._byKey.size;
  }

  get capacity(): number {
    return this._capacity;
  }

  get textureSize(): number {
    return this._texSize;
  }

  get format(): ImageryCompositeFormat {
    return this._format;
  }

  get gpuBytes(): number {
    return this._gpuBytes;
  }

  /** Begin per-frame tileSlot -> imageryLayer mapping. */
  beginFrame(): void {
    if (this._destroyed) {
      return;
    }
    this._frameCounter++;
    this._frameActiveCount = 0;
    this._frameBindings.length = 0;
    this._pendingUploads.length = 0;
    this._slotMapScratch.fill(INVALID_IMAGERY_LAYER);
  }

  /**
   * Bind one terrain tile slot to its ready precomposited imagery texture.
   * Returns `true` if bound cleanly into the atlas, or `false` if atlas capacity is exhausted this frame.
   */
  bindTileSlot(tileSlot: number, tileKey: string, composite: ReadyTileImageryComposite): boolean {
    if (this._destroyed || tileSlot < 0 || tileSlot >= this.maxTileSlots) {
      return false;
    }
    const desiredSize = composite.size > 256 ? 512 : 256;
    const formatMismatch =
      this._atlasTexture !== undefined &&
      this._format !== composite.format &&
      (this._frameBindings.length === 0 || composite.format === 'rgba16float');

    if (this._atlasTexture === undefined || formatMismatch || desiredSize > this._texSize) {
      const nextFormat =
        this._atlasTexture === undefined || this._frameBindings.length === 0
          ? composite.format
          : this._format === 'rgba16float' || composite.format === 'rgba16float'
            ? 'rgba16float'
            : 'rgba8unorm';
      const nextSize =
        this._atlasTexture === undefined || this._format !== nextFormat
          ? Math.max(this._frameBindings.length > 0 ? this._texSize : 0, desiredSize)
          : Math.max(this._texSize, desiredSize);
      const nextCap = Math.max(INITIAL_ATLAS_LAYERS, this._capacity);
      const priorBindings = this._frameBindings.splice(0);
      this._recreateAtlas(nextFormat, nextSize, Math.min(nextCap, MAX_ATLAS_LAYERS), false);
      if (priorBindings.length > 0) {
        this._slotMapScratch.fill(INVALID_IMAGERY_LAYER);
        this._frameActiveCount = 0;
        for (let i = 0; i < priorBindings.length; i++) {
          const prev = priorBindings[i]!;
          this.bindTileSlot(prev.tileSlot, prev.tileKey, prev.composite);
        }
      }
    }

    let entry = this._byKey.get(tileKey);
    if (entry === undefined) {
      const layer = this._allocateLayer();
      if (layer < 0) {
        return false;
      }
      entry = {
        key: tileKey,
        layer,
        sourceTexture: undefined,
        committedVersion: -1,
        lastUsedFrame: this._frameCounter,
      };
      this._byKey.set(tileKey, entry);
      this._byLayer[layer] = entry;
    } else {
      entry.lastUsedFrame = this._frameCounter;
    }

    if (entry.sourceTexture !== composite.texture || entry.committedVersion !== composite.version) {
      this._pendingUploads.push({ entry, composite });
    }
    this._slotMapScratch[tileSlot] = entry.layer >>> 0;
    this._frameActiveCount++;
    this._frameBindings.push({ tileSlot, tileKey, composite });
    return true;
  }

  /** Flush changed tileSlot -> imageryLayer mappings and reclaim idle VRAM after prolonged inactivity. */
  endFramePreparation(): void {
    if (this._destroyed) {
      return;
    }
    if (this._frameActiveCount === 0) {
      if (this._atlasTexture !== undefined && ++this._idleFrames >= IDLE_RELEASE_FRAMES) {
        this._releaseAtlasToDummy();
      }
    } else {
      this._idleFrames = 0;
    }

    let changed = this._slotMapDirty;
    if (!changed) {
      for (let i = 0; i < this.maxTileSlots; i++) {
        if (this._slotMapScratch[i] !== this._committedSlotMap[i]) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      this._backend.device.queue.writeBuffer(this._slotMapBuffer, 0, this._slotMapScratch);
      this._slotMapDirty = true;
    }
  }

  /**
   * Encode pending atlas growth copies and dirty tile imagery transfers into the frame encoder
   * BEFORE Terrain Nanite renders. Executes zero GPU commands on steady frames.
   */
  encodeUpdates(encoder: GPUCommandEncoder): void {
    if (this._destroyed || this._atlasTexture === undefined) {
      return;
    }
    if (this._pendingGrowCopy !== undefined) {
      const grow = this._pendingGrowCopy;
      this._pendingGrowCopy = undefined;
      this._encodedGrowCopy = grow;
      for (let m = 0; m < grow.mipCount; m++) {
        const dim = Math.max(1, grow.texSize >> m);
        encoder.copyTextureToTexture(
          { texture: grow.srcTexture, mipLevel: m, origin: [0, 0, 0] },
          { texture: this._atlasTexture, mipLevel: m, origin: [0, 0, 0] },
          [dim, dim, grow.layerCount]
        );
      }
    }
    if (this._pendingUploads.length === 0) {
      return;
    }
    const blitPipe = this._blitPipelines.get(this._format)!.pipeline!;
    const sliceOffsetBase = this._texSize >= 512 ? 10 : 0;

    for (let i = 0; i < this._pendingUploads.length; i++) {
      const item = this._pendingUploads[i]!;
      const { entry, composite } = item;
      if (composite.size === this._texSize && composite.format === this._format) {
        for (let m = 0; m < this._mipCount; m++) {
          const dim = Math.max(1, this._texSize >> m);
          encoder.copyTextureToTexture(
            { texture: composite.texture, mipLevel: m, origin: [0, 0, 0] },
            { texture: this._atlasTexture, mipLevel: m, origin: [0, 0, entry.layer] },
            [dim, dim, 1]
          );
        }
      } else {
        const srcView = composite.texture.createView({ dimension: '2d' });
        const bg = this._backend.device.createBindGroup({
          label: 'terrainImageryAtlas.blitBG',
          layout: this._blitGroupLayout.layout,
          entries: [
            { binding: 0, resource: this._blitSampler },
            { binding: 1, resource: srcView },
            {
              binding: 2,
              resource: { buffer: this._blitUniformBuffer, offset: 0, size: 16 },
            },
          ],
        });
        for (let m = 0; m < this._mipCount; m++) {
          const dstView = this._getLayerMipView(entry.layer, m);
          const pass = encoder.beginRenderPass({
            label: 'terrainImageryAtlas.blitMip',
            colorAttachments: [
              {
                view: dstView,
                loadOp: 'clear',
                storeOp: 'store',
                clearValue: { r: 0, g: 0, b: 0, a: 0 },
              },
            ],
          });
          pass.setPipeline(blitPipe);
          pass.setBindGroup(0, bg, [(sliceOffsetBase + m) * BLIT_UNIFORM_STRIDE]);
          pass.draw(3);
          pass.end();
        }
      }
      this._encodedUploads.push(item);
    }
    this._pendingUploads.length = 0;
  }

  /** Commit uploaded tile versions on frame acceptance, or leave uncommitted for automatic retry on abort. */
  settle(submitted: boolean): void {
    if (submitted) {
      for (let i = 0; i < this._encodedUploads.length; i++) {
        const item = this._encodedUploads[i]!;
        item.entry.sourceTexture = item.composite.texture;
        item.entry.committedVersion = item.composite.version;
      }
      this._encodedUploads.length = 0;
      this._encodedGrowCopy = undefined;
      if (this._slotMapDirty) {
        this._committedSlotMap.set(this._slotMapScratch);
        this._slotMapDirty = false;
      }
      this._drainPendingReleases();
    } else {
      this._encodedUploads.length = 0;
      if (this._encodedGrowCopy !== undefined) {
        this._pendingGrowCopy = this._encodedGrowCopy;
        this._encodedGrowCopy = undefined;
      }
    }
  }

  /** Drop all cached tile layers (e.g. on terrain/imagery cache invalidation). */
  clear(): void {
    if (this._destroyed) {
      return;
    }
    this._frameBindings.length = 0;
    this._pendingUploads.length = 0;
    this._encodedUploads.length = 0;
    this._pendingGrowCopy = undefined;
    this._encodedGrowCopy = undefined;
    this._frameActiveCount = 0;
    this._slotMapScratch.fill(INVALID_IMAGERY_LAYER);
    this._slotMapDirty = true;
    this._releaseAtlasToDummy();
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._frameBindings.length = 0;
    this._pendingUploads.length = 0;
    this._encodedUploads.length = 0;
    this._pendingGrowCopy = undefined;
    this._encodedGrowCopy = undefined;
    this._byKey.clear();
    this._byLayer.length = 0;
    this._freeLayers.length = 0;
    this._atlasMipViews.length = 0;

    const b = this._backend;
    if (this._atlasTexture !== undefined) {
      this._pendingReleaseTextures.push(this._atlasTexture);
      this._atlasTexture = undefined;
      this._atlasView = undefined;
    }
    this._drainPendingReleases();
    if (!b.destroyed && b.hasTextureResource(this._dummyTexture)) {
      b.releaseTextureResource(this._dummyTexture);
    }
    b.releaseSamplerResource(this._sampler);
    b.releaseSamplerResource(this._blitSampler);
    b.releaseBufferResource(this._slotMapBuffer);
    b.releaseBufferResource(this._blitUniformBuffer);
    for (const pipe of this._blitPipelines.values()) {
      b.pipelineCompiler.release(pipe);
    }
    this._blitPipelines.clear();
    b.shaderCompiler.release(this._blitVertModule);
    b.shaderCompiler.release(this._blitFragModule);
    this._gpuBytes = 0;
  }

  private _allocateLayer(): number {
    if (this._freeLayers.length > 0) {
      return this._freeLayers.pop()!;
    }
    // Prefer LRU eviction of tiles NOT used in the current frame before growing VRAM.
    let victim: AtlasLayerEntry | undefined;
    for (let i = 0; i < this._byLayer.length; i++) {
      const entry = this._byLayer[i];
      if (entry === undefined || entry.lastUsedFrame === this._frameCounter) {
        continue;
      }
      if (victim === undefined || entry.lastUsedFrame < victim.lastUsedFrame) {
        victim = entry;
      }
    }
    if (victim !== undefined) {
      this._byKey.delete(victim.key);
      this._byLayer[victim.layer] = undefined;
      return victim.layer;
    }
    // Every current layer is actively bound in this frame -> grow array capacity up to MAX_ATLAS_LAYERS.
    if (this._capacity < MAX_ATLAS_LAYERS) {
      const nextCap = Math.min(MAX_ATLAS_LAYERS, Math.max(INITIAL_ATLAS_LAYERS, this._capacity * 2));
      this._recreateAtlas(this._format, this._texSize, nextCap, true);
      if (this._freeLayers.length > 0) {
        return this._freeLayers.pop()!;
      }
    }
    return -1;
  }

  private _recreateAtlas(
    format: ImageryCompositeFormat,
    texSize: number,
    capacity: number,
    preserveContents: boolean
  ): void {
    const oldTex = this._atlasTexture;
    const oldCap = this._capacity;
    const oldSize = this._texSize;
    const oldMips = this._mipCount;
    const mipCount = 1 + Math.floor(Math.log2(texSize));

    const nextTex = this._backend.createTextureResource({
      label: `terrainImageryAtlas.${format}.${texSize}x${capacity}`,
      size: [texSize, texSize, capacity],
      mipLevelCount: mipCount,
      format,
      usage: USAGE_TEXTURE_BINDING | USAGE_RENDER_ATTACHMENT | USAGE_COPY_DST | USAGE_COPY_SRC,
    });
    const nextView = this._backend.createTextureView(nextTex, {
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: capacity,
    });

    if (oldTex !== undefined) {
      this._pendingReleaseTextures.push(oldTex);
    }
    this._atlasTexture = nextTex;
    this._atlasView = nextView;
    this._atlasMipViews = new Array<GPUTextureView[]>(capacity);
    this._format = format;
    this._texSize = texSize;
    this._mipCount = mipCount;
    this._capacity = capacity;

    const bpp = format === 'rgba16float' ? 8 : 4;
    let perLayerBytes = 0;
    for (let m = 0; m < mipCount; m++) {
      const dim = Math.max(1, texSize >> m);
      perLayerBytes += dim * dim * bpp;
    }
    this._gpuBytes = perLayerBytes * capacity;

    if (preserveContents && oldTex !== undefined && oldCap > 0 && oldSize === texSize) {
      this._pendingGrowCopy = {
        srcTexture: oldTex,
        layerCount: oldCap,
        texSize: oldSize,
        mipCount: oldMips,
      };
      this._byLayer.length = capacity;
      for (let i = capacity - 1; i >= oldCap; i--) {
        this._freeLayers.push(i);
      }
    } else {
      this._pendingGrowCopy = undefined;
      this._encodedGrowCopy = undefined;
      this._byKey.clear();
      this._byLayer.length = capacity;
      this._byLayer.fill(undefined);
      this._freeLayers.length = 0;
      for (let i = capacity - 1; i >= 0; i--) {
        this._freeLayers.push(i);
      }
      this._pendingUploads.length = 0;
      this._slotMapDirty = true;
    }

    this._bindGroup = this._createDisplayBindGroup(nextView);
    this._bindGroupRevision++;
  }

  private _releaseAtlasToDummy(): void {
    if (this._atlasTexture !== undefined) {
      this._pendingReleaseTextures.push(this._atlasTexture);
      this._atlasTexture = undefined;
      this._atlasView = undefined;
    }
    this._atlasMipViews.length = 0;
    this._byKey.clear();
    this._byLayer.length = 0;
    this._freeLayers.length = 0;
    this._texSize = 0;
    this._mipCount = 0;
    this._capacity = 0;
    this._gpuBytes = 0;
    this._idleFrames = 0;
    this._pendingGrowCopy = undefined;
    this._encodedGrowCopy = undefined;
    this._bindGroup = this._createDisplayBindGroup(this._dummyView);
    this._bindGroupRevision++;
  }

  private _getLayerMipView(layer: number, mip: number): GPUTextureView {
    let mipList = this._atlasMipViews[layer];
    if (mipList === undefined) {
      mipList = new Array<GPUTextureView>(this._mipCount);
      this._atlasMipViews[layer] = mipList;
    }
    let view = mipList[mip];
    if (view === undefined) {
      view = this._backend.createTextureView(this._atlasTexture!, {
        dimension: '2d',
        baseArrayLayer: layer,
        arrayLayerCount: 1,
        baseMipLevel: mip,
        mipLevelCount: 1,
      });
      mipList[mip] = view;
    }
    return view;
  }

  private _createDisplayBindGroup(arrayView: GPUTextureView): GPUBindGroup {
    return this._backend.device.createBindGroup({
      label: 'terrainImageryAtlas.displayBG',
      layout: this.groupLayout.layout,
      entries: [
        { binding: 0, resource: this._sampler },
        { binding: 1, resource: arrayView },
        { binding: 2, resource: { buffer: this._slotMapBuffer } },
      ],
    });
  }

  private _drainPendingReleases(): void {
    if (this._pendingReleaseTextures.length === 0) {
      return;
    }
    const b = this._backend;
    for (let i = 0; i < this._pendingReleaseTextures.length; i++) {
      const tex = this._pendingReleaseTextures[i]!;
      if (!b.destroyed && b.hasTextureResource(tex)) {
        b.releaseTextureResource(tex);
      }
    }
    this._pendingReleaseTextures.length = 0;
  }
}
