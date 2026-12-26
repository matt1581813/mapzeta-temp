import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { BindGroupLayoutRecord } from '../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import type { GltfOutlineDrawItem } from '../model/GltfStyleController.js';
import { MAX_OUTLINE_GROUPS, type OutlineGroupRegistry } from '../model/OutlineGroupRegistry.js';
import staticModelVertexCode from '../model/shaders/staticModelVertex.wgsl';
import type { NaniteUnifiedRuntime } from '../virtualGeometry/unified/NaniteUnifiedRuntime.js';
import clusterAbiCode from '../virtualGeometry/unified/shaders/common/naniteClusterAbi.wgsl';
import clusterDecodeCode from '../virtualGeometry/unified/shaders/common/naniteClusterDecode.wgsl';
import featureStyleCode from '../virtualGeometry/unified/shaders/naniteFeatureStyle.wgsl';
import compositeCode from './shaders/selectionOutlineComposite.wgsl';
import gltfMaskCode from './shaders/selectionOutlineGltfMask.wgsl';
import naniteMaskCode from './shaders/selectionOutlineNaniteMask.wgsl';

const STAGE_VERTEX = 1;
const STAGE_FRAGMENT = 2;
const TEXTURE_USAGE_RENDER_AND_SAMPLED = 0x10 | 0x04;
const MAX_NANITE_BANKS = 24;
const MASK_PARAM_STRIDE = 256;
const GROUP_STYLE_STRIDE_FLOATS = 12; // 48 bytes = 3 * vec4f
const GROUP_STYLE_BUFFER_BYTES = (MAX_OUTLINE_GROUPS + 1) * GROUP_STYLE_STRIDE_FLOATS * 4;
const COMPOSITE_UNIFORM_BYTES = 16;

const MAX_BLEND_COMPONENT: GPUBlendComponent = {
  srcFactor: 'one',
  dstFactor: 'one',
  operation: 'max',
};

const ALPHA_BLEND: GPUBlendState = {
  color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
};

interface ScreenMask {
  readonly width: number;
  readonly height: number;
  readonly tilesX: number;
  readonly depth: SceneDepthSnapshot;
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly tileActive: GPUBuffer;
  readonly naniteDepthGroup: GPUBindGroup;
  readonly gltfDepthGroup: GPUBindGroup;
  readonly compositeGroup: GPUBindGroup;
}

/**
 * On-demand post-tonemap / post-TAA selection outline pass supporting opaque Nanite, double-sided
 * translucent glass, static glTF, multi-group colors/widths, and configurable X-Ray occluded contours.
 * Skipped with 0 GPU passes and 0 screen VRAM when no outlined targets are active.
 */
export class SelectionOutlinePass {
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _pipelines: PipelineHandle<GPURenderPipeline>[] = [];
  private _naniteBankLayout!: BindGroupLayoutRecord;
  private _naniteViewLayout!: BindGroupLayoutRecord;
  private _naniteDepthLayout!: BindGroupLayoutRecord;
  private _gltfDepthLayout!: BindGroupLayoutRecord;
  private _compositeLayout!: BindGroupLayoutRecord;

  private _naniteMaskPipeline!: PipelineHandle<GPURenderPipeline>;
  private _compositePipeline!: PipelineHandle<GPURenderPipeline>;
  private _gltfMaskModule: GPUShaderModule | undefined;
  private _gltfMaskPipeline: GPURenderPipeline | undefined;

  private _maskParamsBuffer: GPUBuffer | undefined;
  private _groupStylesBuffer: GPUBuffer | undefined;
  private _compositeUniformBuffer: GPUBuffer | undefined;

  private readonly _maskParamWords = new Uint32Array(MAX_NANITE_BANKS * (MASK_PARAM_STRIDE / 4));
  private readonly _groupStyleFloats = new Float32Array(
    (MAX_OUTLINE_GROUPS + 1) * GROUP_STYLE_STRIDE_FLOATS
  );
  private readonly _compositeWords = new Uint32Array(4);

  private _screen: ScreenMask | undefined;
  private _naniteBankGroups: GPUBindGroup[] = [];
  private _cachedNaniteKey:
    | {
        runtime: NaniteUnifiedRuntime;
        bankRev: number;
        dirRev: number;
        sceneRev: number;
        cullRev: number;
        styleRev: number;
        outlineRefsOffset: number;
      }
    | undefined;
  private _cachedOutlineRev = -1;
  private _maxOutlineRadius = 2;
  private _destroyed = false;

  private constructor(private readonly _backend: WebGPUBackend) {}

  static async create(backend: WebGPUBackend): Promise<SelectionOutlinePass> {
    const pass = new SelectionOutlinePass(backend);
    try {
      await pass._prepare();
      return pass;
    } catch (error) {
      pass.destroy();
      throw error;
    }
  }

  private async _prepare(): Promise<void> {
    const b = this._backend;
    const V = STAGE_VERTEX;
    const F = STAGE_FRAGMENT;
    const layout = (entries: GPUBindGroupLayoutEntry[]) => b.bindGroupLayouts.getOrCreate({ entries });

    const emptyLayout = await layout([]);
    this._naniteBankLayout = await layout(
      [0, 1, 2, 3, 4, 5].map((binding) => ({
        binding,
        visibility: V,
        buffer: { type: 'read-only-storage' as const },
      }))
    );
    this._naniteViewLayout = await layout([
      { binding: 0, visibility: V, buffer: { type: 'uniform', minBindingSize: 96 } },
    ]);
    this._naniteDepthLayout = await layout([
      {
        binding: 0,
        visibility: V,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
      },
      { binding: 1, visibility: F, texture: { sampleType: 'depth' } },
      { binding: 2, visibility: F, buffer: { type: 'storage' } },
    ]);
    this._gltfDepthLayout = await layout([
      { binding: 0, visibility: F, texture: { sampleType: 'depth' } },
      { binding: 1, visibility: F, buffer: { type: 'storage' } },
    ]);
    this._compositeLayout = await layout([
      { binding: 0, visibility: F, buffer: { type: 'uniform', minBindingSize: COMPOSITE_UNIFORM_BYTES } },
      { binding: 1, visibility: F, texture: { sampleType: 'float' } },
      { binding: 2, visibility: F, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: F, buffer: { type: 'read-only-storage' } },
    ]);

    const naniteMaskPl = await b.pipelineLayouts.getOrCreate([
      this._naniteBankLayout,
      this._naniteViewLayout,
      this._naniteDepthLayout,
      emptyLayout,
    ]);
    const compositePl = await b.pipelineLayouts.getOrCreate([
      this._compositeLayout,
      emptyLayout,
      emptyLayout,
      emptyLayout,
    ]);

    const acquireMod = async (id: string, stage: 'vertex' | 'fragment', entryPoints: string[], code: string) => {
      const mod = await b.shaderCompiler.acquireModule({
        source: await createShaderSource({ id, stage, entryPoints, code }),
      });
      this._modules.push(mod);
      return mod;
    };

    const assembledNaniteMaskCode = `${highLowCode}\n${clusterAbiCode}\n${clusterDecodeCode}\n${featureStyleCode}\n${naniteMaskCode}`;
    const naniteVert = await acquireMod(
      'selectionOutline.naniteMask.vertex',
      'vertex',
      ['drawOutlineNanite'],
      assembledNaniteMaskCode
    );
    const naniteFrag = await acquireMod(
      'selectionOutline.naniteMask.fragment',
      'fragment',
      ['writeOutlineMask'],
      assembledNaniteMaskCode
    );
    const compVert = await acquireMod(
      'selectionOutline.composite.vertex',
      'vertex',
      ['outlineFullscreenVertex'],
      compositeCode
    );
    const compFrag = await acquireMod(
      'selectionOutline.composite.fragment',
      'fragment',
      ['outlineCompositeFragment'],
      compositeCode
    );

    this._naniteMaskPipeline = await b.pipelineCompiler.acquireRender({
      layout: naniteMaskPl,
      vertex: { module: naniteVert, entryPoint: 'drawOutlineNanite' },
      fragment: {
        module: naniteFrag,
        entryPoint: 'writeOutlineMask',
        targets: [
          {
            format: 'rg8unorm',
            blend: { color: MAX_BLEND_COMPONENT, alpha: MAX_BLEND_COMPONENT },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    this._pipelines.push(this._naniteMaskPipeline);

    this._compositePipeline = await b.pipelineCompiler.acquireRender({
      layout: compositePl,
      vertex: { module: compVert, entryPoint: 'outlineFullscreenVertex' },
      fragment: {
        module: compFrag,
        entryPoint: 'outlineCompositeFragment',
        targets: [{ format: b.format, blend: ALPHA_BLEND }],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    this._pipelines.push(this._compositePipeline);

    this._maskParamsBuffer = b.createBufferResource({
      label: 'selection outline nanite mask params',
      size: MAX_NANITE_BANKS * MASK_PARAM_STRIDE,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._groupStylesBuffer = b.createBufferResource({
      label: 'selection outline group styles',
      size: GROUP_STYLE_BUFFER_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this._compositeUniformBuffer = b.createBufferResource({
      label: 'selection outline composite params',
      size: COMPOSITE_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
  }

  /** Release screen-sized rg8unorm mask and tile-activity buffer immediately when no outlines remain active. */
  releaseScreen(): void {
    if (this._screen !== undefined) {
      this._screen.texture.destroy();
      this._backend.releaseBufferResource(this._screen.tileActive);
      this._screen = undefined;
    }
  }

  /**
   * Encode outline mask raster (Nanite + glTF) and screen-space composite onto presentation view.
   * No-ops cleanly if neither Nanite nor glTF has any outlined geometry.
   */
  encode(
    encoder: GPUCommandEncoder,
    presentationView: GPURenderPassColorAttachment['view'],
    depth: SceneDepthSnapshot,
    outlines: OutlineGroupRegistry,
    nanite: NaniteUnifiedRuntime | undefined,
    gltfItems: readonly GltfOutlineDrawItem[]
  ): void {
    if (this._destroyed || !outlines.hasActiveOutlines) {
      this.releaseScreen();
      return;
    }
    const drawNanite =
      nanite !== undefined && nanite.hasActiveInstances && nanite.hasActiveOutlines && nanite.pagePool.banks.length > 0;
    const drawGltf = gltfItems.length > 0;
    if (!drawNanite && !drawGltf) {
      return;
    }

    this._syncGroupStyles(outlines);
    const screen = this._ensureScreen(depth);

    if (drawNanite) {
      this._refreshNaniteBindings(nanite);
    }

    // 1. Mask pass: reset 16x16 active tile flags, then render only outlined Nanite clusters & glTF draws.
    encoder.clearBuffer(screen.tileActive);
    const maskPass = encoder.beginRenderPass({
      label: 'selection.outlineMask',
      colorAttachments: [
        {
          view: screen.view,
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });
    if (drawNanite && this._naniteBankGroups.length > 0) {
      const viewGroup = nanite.viewUniforms.command.record.bindGroup;
      if (viewGroup !== undefined) {
        maskPass.setPipeline(this._naniteMaskPipeline.pipeline!);
        maskPass.setBindGroup(1, viewGroup);
        const indirectBuf = nanite.cullPipeline.indirectArgsBuffer;
        const indirectOff = nanite.cullPipeline.outlineDrawIndirectOffsetBytes;
        const bankCount = Math.min(MAX_NANITE_BANKS, this._naniteBankGroups.length);
        for (let b = 0; b < bankCount; b++) {
          maskPass.setBindGroup(0, this._naniteBankGroups[b]!);
          maskPass.setBindGroup(2, screen.naniteDepthGroup, [b * MASK_PARAM_STRIDE]);
          maskPass.drawIndirect(indirectBuf, indirectOff);
        }
      }
    }
    if (drawGltf) {
      const pipeline = this._ensureGltfMaskPipeline(gltfItems[0]!.draw.pipeline);
      maskPass.setPipeline(pipeline);
      maskPass.setBindGroup(2, screen.gltfDepthGroup);
      let prevBindings: GltfOutlineDrawItem['draw']['bindings'] | undefined;
      for (const item of gltfItems) {
        const draw = item.draw;
        if (draw.bindings !== prevBindings) {
          draw.bindings.writeUniforms();
          prevBindings = draw.bindings;
        }
        for (const cmd of draw.bindings.bindGroups.slice(0, 2)) {
          maskPass.setBindGroup(cmd.index, cmd.record.bindGroup!, cmd.dynamicOffsets);
        }
        maskPass.setVertexBuffer(0, draw.positions);
        maskPass.setIndexBuffer(draw.indices, draw.indexFormat);
        maskPass.drawIndexed(draw.indexCount, 1, draw.firstIndex ?? 0, 0, item.outlineGroupId);
      }
    }
    maskPass.end();

    // 2. Composite pass: alpha-blend crisp distance-field outline + optional X-Ray onto presentation view.
    this._compositeWords[0] = screen.width;
    this._compositeWords[1] = screen.height;
    this._compositeWords[2] = this._maxOutlineRadius;
    this._compositeWords[3] = screen.tilesX;
    this._backend.device.queue.writeBuffer(this._compositeUniformBuffer!, 0, this._compositeWords);

    const compPass = encoder.beginRenderPass({
      label: 'selection.outlineComposite',
      colorAttachments: [
        {
          view: presentationView,
          loadOp: 'load',
          storeOp: 'store',
        },
      ],
    });
    compPass.setPipeline(this._compositePipeline.pipeline!);
    compPass.setBindGroup(0, screen.compositeGroup);
    compPass.draw(3);
    compPass.end();
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this.releaseScreen();
    this._naniteBankGroups.length = 0;
    this._cachedNaniteKey = undefined;
    this._gltfMaskPipeline = undefined;
    this._gltfMaskModule = undefined;
    if (this._maskParamsBuffer !== undefined) {
      this._backend.releaseBufferResource(this._maskParamsBuffer);
      this._maskParamsBuffer = undefined;
    }
    if (this._groupStylesBuffer !== undefined) {
      this._backend.releaseBufferResource(this._groupStylesBuffer);
      this._groupStylesBuffer = undefined;
    }
    if (this._compositeUniformBuffer !== undefined) {
      this._backend.releaseBufferResource(this._compositeUniformBuffer);
      this._compositeUniformBuffer = undefined;
    }
    for (const p of this._pipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    this._pipelines.length = 0;
    for (const m of this._modules) {
      this._backend.shaderCompiler.release(m);
    }
    this._modules.length = 0;
  }

  private _syncGroupStyles(outlines: OutlineGroupRegistry): void {
    if (this._cachedOutlineRev === outlines.revision) {
      return;
    }
    this._cachedOutlineRev = outlines.revision;
    const f = this._groupStyleFloats;
    f.fill(0);
    let maxWidth = 1;
    for (const rec of outlines.getGroups()) {
      const base = rec.groupId * GROUP_STYLE_STRIDE_FLOATS;
      const s = rec.style;
      f[base] = s.color[0];
      f[base + 1] = s.color[1];
      f[base + 2] = s.color[2];
      f[base + 3] = s.color[3];
      f[base + 4] = s.occludedColor[0];
      f[base + 5] = s.occludedColor[1];
      f[base + 6] = s.occludedColor[2];
      f[base + 7] = s.occludedColor[3];
      f[base + 8] = s.width;
      f[base + 9] = s.xray ? 1 : 0;
      f[base + 10] = s.xrayDash ? 1 : 0;
      f[base + 11] = s.xrayFillAlpha;
      if (s.width > maxWidth) {
        maxWidth = s.width;
      }
    }
    this._maxOutlineRadius = Math.min(8, Math.max(1, Math.ceil(maxWidth)));
    this._backend.device.queue.writeBuffer(this._groupStylesBuffer!, 0, f);
  }

  private _ensureScreen(depth: SceneDepthSnapshot): ScreenMask {
    if (this._screen !== undefined && this._screen.depth === depth) {
      return this._screen;
    }
    this.releaseScreen();
    const device = this._backend.device;
    const width = Math.max(1, depth.width);
    const height = Math.max(1, depth.height);
    const tilesX = Math.max(1, (width + 15) >> 4);
    const tilesY = Math.max(1, (height + 15) >> 4);
    const tileActive = this._backend.createBufferResource({
      label: 'selection outline active 16x16 tiles',
      size: tilesX * tilesY * 4,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    const texture = device.createTexture({
      label: 'selection outline rg8unorm mask',
      size: { width, height },
      format: 'rg8unorm',
      usage: TEXTURE_USAGE_RENDER_AND_SAMPLED,
    });
    const view = texture.createView();
    const naniteDepthGroup = device.createBindGroup({
      label: 'selection outline nanite depth',
      layout: this._naniteDepthLayout.layout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: this._maskParamsBuffer!,
            offset: 0,
            size: 16,
          },
        },
        { binding: 1, resource: depth.view },
        { binding: 2, resource: { buffer: tileActive } },
      ],
    });
    const gltfDepthGroup = device.createBindGroup({
      label: 'selection outline gltf depth',
      layout: this._gltfDepthLayout.layout,
      entries: [
        { binding: 0, resource: depth.view },
        { binding: 1, resource: { buffer: tileActive } },
      ],
    });
    const compositeGroup = device.createBindGroup({
      label: 'selection outline composite',
      layout: this._compositeLayout.layout,
      entries: [
        {
          binding: 0,
          resource: {
            buffer: this._compositeUniformBuffer!,
            offset: 0,
            size: COMPOSITE_UNIFORM_BYTES,
          },
        },
        { binding: 1, resource: view },
        { binding: 2, resource: { buffer: this._groupStylesBuffer! } },
        { binding: 3, resource: { buffer: tileActive } },
      ],
    });
    this._screen = {
      width,
      height,
      tilesX,
      depth,
      texture,
      view,
      tileActive,
      naniteDepthGroup,
      gltfDepthGroup,
      compositeGroup,
    };
    return this._screen;
  }

  private _refreshNaniteBindings(nanite: NaniteUnifiedRuntime): void {
    const pool = nanite.pagePool;
    const scene = nanite.sceneTable;
    const cull = nanite.cullPipeline;
    const stylePool = nanite.stylePool;
    const outlineRefsOffset = cull.outlineRefsBufferWordOffset;
    const prev = this._cachedNaniteKey;
    if (
      prev !== undefined &&
      prev.runtime === nanite &&
      prev.bankRev === pool.bankRevision &&
      prev.dirRev === pool.directoryRevision &&
      prev.sceneRev === scene.bindingRevision &&
      prev.cullRev === cull.bindingRevision &&
      prev.styleRev === stylePool.bindingRevision &&
      prev.outlineRefsOffset === outlineRefsOffset
    ) {
      return;
    }
    const device = this._backend.device;
    const banks = pool.banks;
    const groups: GPUBindGroup[] = [];
    const strideWords = MASK_PARAM_STRIDE / 4;
    const limit = Math.min(MAX_NANITE_BANKS, banks.length);
    for (let b = 0; b < limit; b++) {
      groups.push(
        device.createBindGroup({
          label: `selection outline nanite bank ${b}`,
          layout: this._naniteBankLayout.layout,
          entries: [
            { binding: 0, resource: { buffer: banks[b]!.buffer } },
            { binding: 1, resource: { buffer: pool.clusterDirectoryBuffer } },
            { binding: 2, resource: { buffer: cull.workArenaBuffer } },
            { binding: 3, resource: { buffer: scene.instancesBuffer } },
            { binding: 4, resource: { buffer: scene.transformsBuffer } },
            { binding: 5, resource: { buffer: stylePool.buffer } },
          ],
        })
      );
      const wOff = b * strideWords;
      this._maskParamWords[wOff] = b;
      this._maskParamWords[wOff + 1] = outlineRefsOffset;
      this._maskParamWords[wOff + 2] = 0;
      this._maskParamWords[wOff + 3] = 0;
    }
    device.queue.writeBuffer(this._maskParamsBuffer!, 0, this._maskParamWords);
    this._naniteBankGroups = groups;
    this._cachedNaniteKey = {
      runtime: nanite,
      bankRev: pool.bankRevision,
      dirRev: pool.directoryRevision,
      sceneRev: scene.bindingRevision,
      cullRev: cull.bindingRevision,
      styleRev: stylePool.bindingRevision,
      outlineRefsOffset,
    };
  }

  private _ensureGltfMaskPipeline(sourcePipeline: GPURenderPipeline): GPURenderPipeline {
    if (this._gltfMaskPipeline !== undefined) {
      return this._gltfMaskPipeline;
    }
    const device = this._backend.device;
    this._gltfMaskModule ??= device.createShaderModule({
      label: 'selection outline gltf mask',
      code: highLowCode + staticModelVertexCode + gltfMaskCode,
    });
    const layout = device.createPipelineLayout({
      bindGroupLayouts: [
        sourcePipeline.getBindGroupLayout(0),
        sourcePipeline.getBindGroupLayout(1),
        this._gltfDepthLayout.layout,
      ],
    });
    this._gltfMaskPipeline = device.createRenderPipeline({
      label: 'selection outline gltf mask',
      layout,
      vertex: {
        module: this._gltfMaskModule,
        entryPoint: 'drawOutlineGltf',
        buffers: [{ arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] }],
      },
      fragment: {
        module: this._gltfMaskModule,
        entryPoint: 'writeOutlineGltfMask',
        targets: [
          {
            format: 'rg8unorm',
            blend: { color: MAX_BLEND_COMPONENT, alpha: MAX_BLEND_COMPONENT },
          },
        ],
      },
      primitive: { topology: 'triangle-list', cullMode: 'none' },
    });
    return this._gltfMaskPipeline;
  }
}
