/**
 * Independent 3D RK2 wind streamline advection & camera-facing ribbon renderer (`WindStreamlinePass`).
 *
 * Hard architecture invariants:
 * - Independent `@group(1)` consumer of `SceneWindHub` (0 Storage Buffers on @group(1), 0 slot contention with buildings/clouds).
 * - Speed color mapping: cool teal-green at `minSpeedMps` -> emerald -> gold -> hot red at `maxSpeedMps` (both configurable).
 * - Reverse-Z translucent alpha-blended ribbons (`depthCompare: 'greater-equal'`, `depthWriteEnabled: false`).
 * - Clean solid obstacle respawn (fills entire trail history on respawn to prevent cross-domain streak artifacts).
 */

import type { NormalizedWindVisualizationConfig } from '../../../../shared/wind/WindFieldProtocol.js';
import sceneWindSampleWgsl from '../../../gpu/shaderLibrary/sceneWindSample.wgsl';
import type { SceneWindGpuBackend, SceneWindHub } from '../SceneWindHub.js';
import windStreamlineComputeBodyWgsl from './shaders/windStreamlineCompute.wgsl';
import windStreamlineRenderWgsl from './shaders/windStreamlineRender.wgsl';

export const STREAMLINE_TRAIL_SEGMENTS = 48;
const TRAIL_SAMPLE_INTERVAL_SEC = 0.032; // ~1.5s continuous curved ribbon at any monitor refresh rate (60..240 Hz)
const SIM_UBO_BYTES = 64; // 4 x vec4
const RENDER_UBO_BYTES = 112; // mat4x4f (64B) + 3 x vec4 (48B)
const CONSUMER_ID = 'WindStreamlinePass';

/** Full assembled compute WGSL source for native compilation & tests. */
export const WIND_STREAMLINE_COMPUTE_WGSL = `${sceneWindSampleWgsl}\n${windStreamlineComputeBodyWgsl}`;
/** Full render WGSL source for native compilation & tests. */
export const WIND_STREAMLINE_RENDER_WGSL = windStreamlineRenderWgsl;

export interface WindStreamlineRenderInput {
  readonly viewProjEnuColMajor: Float32Array | readonly number[];
  readonly cameraPosEnu: readonly [number, number, number];
  readonly colorFormat: GPUTextureFormat;
  readonly depthFormat?: GPUTextureFormat | undefined;
  readonly opacity?: number | undefined;
}

/**
 * Compute + Render owner for 3D swirling/street-canyon wind streamlines.
 */
export class WindStreamlinePass {
  private readonly _backend: SceneWindGpuBackend;
  private readonly _hub: SceneWindHub;
  private _destroyed = false;

  private _computeModule: GPUShaderModule | undefined;
  private _renderModule: GPUShaderModule | undefined;
  private _computePipeline: GPUComputePipeline | undefined;
  private _computeBgl0: GPUBindGroupLayout | undefined;
  private _renderBgl0: GPUBindGroupLayout | undefined;
  private readonly _renderPipelines = new Map<string, GPURenderPipeline>();
  private readonly _compiling = new Map<string, Promise<void>>();

  private _simUbo: GPUBuffer | undefined;
  private _renderUbo: GPUBuffer | undefined;
  private _headsBuf: GPUBuffer | undefined;
  private _trailsBuf: GPUBuffer | undefined;
  private _computeBg0: GPUBindGroup | undefined;
  private _renderBg0: GPUBindGroup | undefined;
  private _allocatedCount = 0;
  private _frameSerial = 0;
  private _needsRespawnAll = true;
  private _sampleAccumSec = 0;

  private readonly _simRaw = new ArrayBuffer(SIM_UBO_BYTES);
  private readonly _simU32 = new Uint32Array(this._simRaw);
  private readonly _simF32 = new Float32Array(this._simRaw);
  private readonly _renderRaw = new ArrayBuffer(RENDER_UBO_BYTES);
  private readonly _renderF32 = new Float32Array(this._renderRaw);
  private readonly _renderU32 = new Uint32Array(this._renderRaw);

  constructor(backend: SceneWindGpuBackend, hub: SceneWindHub) {
    this._backend = backend;
    this._hub = hub;
  }

  get destroyed(): boolean {
    return this._destroyed;
  }

  get allocatedStreamlineCount(): number {
    return this._allocatedCount;
  }

  /** Asynchronously compile compute + render pipelines for the given render target format pair. */
  async prepare(
    colorFormat: GPUTextureFormat,
    depthFormat: GPUTextureFormat | undefined = 'depth32float',
    initialCount = 2048
  ): Promise<void> {
    if (this._destroyed) {
      return;
    }
    const key = `${colorFormat}|${depthFormat ?? 'none'}`;
    if (this._computePipeline !== undefined && this._renderPipelines.has(key)) {
      this._ensureStreamlineBuffers(initialCount);
      return;
    }
    let pending = this._compiling.get(key);
    if (pending === undefined) {
      pending = this._compileAndAllocate(colorFormat, depthFormat, initialCount).finally(() => {
        this._compiling.delete(key);
      });
      this._compiling.set(key, pending);
    }
    await pending;
  }

  /** Force all streamlines to re-seed cleanly (e.g. after major domain teleport or vortex move). */
  resetTrails(): void {
    this._needsRespawnAll = true;
    this._sampleAccumSec = 0;
  }

  /** Advance RK2 streamline trails in Compute using `SceneWindHub` `@group(1)`. */
  encodeStep(encoder: GPUCommandEncoder, dtSeconds: number, vis: NormalizedWindVisualizationConfig): boolean {
    if (
      this._destroyed ||
      !vis.streamlinesEnabled ||
      !this._hub.configuration.enabled ||
      this._computePipeline === undefined
    ) {
      return false;
    }
    const count = vis.streamlineCount;
    this._ensureStreamlineBuffers(count);

    const cfg = this._hub.configuration;
    const ext = cfg.domainExtentM;
    const groundOff = cfg.groundOffsetM;
    const dt = Math.min(0.05, Math.max(0.002, dtSeconds));
    this._frameSerial = (this._frameSerial + 1) >>> 0;
    this._sampleAccumSec += dt;
    let advanceNode = false;
    if (this._sampleAccumSec >= TRAIL_SAMPLE_INTERVAL_SEC) {
      this._sampleAccumSec -= TRAIL_SAMPLE_INTERVAL_SEC;
      if (this._sampleAccumSec > TRAIL_SAMPLE_INTERVAL_SEC) {
        this._sampleAccumSec = 0;
      }
      advanceNode = true;
    }

    const isClipmap = cfg.qualityTier === 'disaster-clipmap-3d';
    const isUrban2D = cfg.qualityTier === 'urban-2d';
    const hasVortex = cfg.localVortex.enabled && cfg.localVortex.peakTangentialMps > 2.0;
    const spanX = isClipmap ? (hasVortex ? 420.0 : Math.min(ext[0], 560.0)) : Math.min(ext[0], 760.0);
    const spanY = isClipmap ? (hasVortex ? 420.0 : Math.min(ext[1], 560.0)) : Math.min(ext[1], 760.0);
    const maxHeightM = isUrban2D
      ? Math.min(ext[2] - 8.0, Math.max(140.0, vis.sliceOffsetM + 60.0))
      : Math.min(ext[2] - 8.0, 575.0);
    const centerX = isClipmap ? cfg.focusEnuM[0] : 0;
    const centerY = isClipmap ? cfg.focusEnuM[1] : 0;

    // 0x00: counts (w bit0 = forceRespawnAll, bit1 = advanceRingNode)
    this._simU32[0] = count;
    this._simU32[1] = STREAMLINE_TRAIL_SEGMENTS;
    this._simU32[2] = this._frameSerial;
    this._simU32[3] = (this._needsRespawnAll ? 1 : 0) | (advanceNode ? 2 : 0);
    // 0x10: timing
    this._simF32[4] = dt;
    this._simF32[5] = isClipmap ? 5.0 : 5.5; // maxAgeSeconds
    this._simF32[6] = 4.0; // spawnHeightMinM
    this._simF32[7] = maxHeightM; // spawnHeightMaxM
    // 0x20: spawnMinGround
    this._simF32[8] = centerX - 0.5 * spanX;
    this._simF32[9] = centerY - 0.5 * spanY;
    this._simF32[10] = groundOff + 2.0;
    this._simF32[11] = groundOff;
    // 0x30: spawnExtentScale
    this._simF32[12] = spanX;
    this._simF32[13] = spanY;
    this._simF32[14] = Math.max(32.0, maxHeightM);
    this._simF32[15] = 1.0;

    this._backend.device.queue.writeBuffer(this._simUbo!, 0, this._simRaw);
    const windBinding = this._hub.writeConsumerUniform(CONSUMER_ID, 'compute');

    const pass = encoder.beginComputePass({ label: 'WindStreamlinePass.step' });
    pass.setPipeline(this._computePipeline);
    pass.setBindGroup(0, this._computeBg0!);
    pass.setBindGroup(1, windBinding.bindGroup);
    pass.dispatchWorkgroups(Math.ceil(count / 64), 1, 1);
    pass.end();

    this._needsRespawnAll = false;
    return true;
  }

  /** Render translucent camera-facing 3D wind ribbons into an active Reverse-Z render pass. */
  encodeRender(
    pass: GPURenderPassEncoder,
    vis: NormalizedWindVisualizationConfig,
    input: WindStreamlineRenderInput
  ): boolean {
    if (
      this._destroyed ||
      !vis.streamlinesEnabled ||
      !this._hub.configuration.enabled ||
      this._renderBg0 === undefined ||
      this._allocatedCount === 0
    ) {
      return false;
    }
    const key = `${input.colorFormat}|${input.depthFormat ?? 'none'}`;
    const pipeline = this._renderPipelines.get(key);
    if (pipeline === undefined) {
      void this.prepare(input.colorFormat, input.depthFormat, vis.streamlineCount);
      return false;
    }

    const drawCount = Math.min(vis.streamlineCount, this._allocatedCount);
    for (let i = 0; i < 16; i++) {
      this._renderF32[i] = input.viewProjEnuColMajor[i] ?? 0;
    }
    this._renderF32[16] = input.cameraPosEnu[0];
    this._renderF32[17] = input.cameraPosEnu[1];
    this._renderF32[18] = input.cameraPosEnu[2];
    this._renderF32[19] = vis.streamlineWidthM;

    this._renderF32[20] = vis.minSpeedMps;
    this._renderF32[21] = vis.maxSpeedMps;
    this._renderF32[22] = input.opacity ?? 0.86;
    this._renderF32[23] = 0;

    this._renderU32[24] = drawCount;
    this._renderU32[25] = STREAMLINE_TRAIL_SEGMENTS;
    this._renderU32[26] = 0;
    this._renderU32[27] = 0;

    this._backend.device.queue.writeBuffer(this._renderUbo!, 0, this._renderRaw);

    pass.setPipeline(pipeline);
    pass.setBindGroup(0, this._renderBg0);
    pass.draw((STREAMLINE_TRAIL_SEGMENTS - 1) * 6, drawCount, 0, 0);
    return true;
  }

  /** Release every owned GPU buffer and consumer binding cleanly. */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._hub.releaseConsumerBinding(CONSUMER_ID);
    if (this._simUbo !== undefined) {
      this._backend.releaseBufferResource(this._simUbo);
      this._simUbo = undefined;
    }
    if (this._renderUbo !== undefined) {
      this._backend.releaseBufferResource(this._renderUbo);
      this._renderUbo = undefined;
    }
    this._releaseTrailBuffers();
    this._computeModule = undefined;
    this._renderModule = undefined;
    this._computePipeline = undefined;
    this._computeBgl0 = undefined;
    this._renderBgl0 = undefined;
    this._renderPipelines.clear();
    this._compiling.clear();
  }

  private _releaseTrailBuffers(): void {
    if (this._headsBuf !== undefined) {
      this._backend.releaseBufferResource(this._headsBuf);
      this._headsBuf = undefined;
    }
    if (this._trailsBuf !== undefined) {
      this._backend.releaseBufferResource(this._trailsBuf);
      this._trailsBuf = undefined;
    }
    this._computeBg0 = undefined;
    this._renderBg0 = undefined;
    this._allocatedCount = 0;
  }

  private _ensureStreamlineBuffers(count: number): void {
    if (this._allocatedCount >= count && this._headsBuf !== undefined && this._trailsBuf !== undefined) {
      return;
    }
    this._releaseTrailBuffers();
    const device = this._backend.device;
    const storageUsage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;

    // StreamlineHead = 2 x vec4 = 32 bytes; trail point = vec4f = 16 bytes
    this._headsBuf = this._backend.createBufferResource({
      label: `WindStreamline.heads.${count}`,
      size: count * 32,
      usage: storageUsage,
    });
    this._trailsBuf = this._backend.createBufferResource({
      label: `WindStreamline.trails.${count}`,
      size: count * STREAMLINE_TRAIL_SEGMENTS * 16,
      usage: storageUsage,
    });
    this._allocatedCount = count;
    this._needsRespawnAll = true;

    this._computeBg0 = device.createBindGroup({
      label: 'WindStreamline.computeBg0',
      layout: this._computeBgl0!,
      entries: [
        { binding: 0, resource: { buffer: this._simUbo! } },
        { binding: 1, resource: { buffer: this._headsBuf } },
        { binding: 2, resource: { buffer: this._trailsBuf } },
      ],
    });
    this._renderBg0 = device.createBindGroup({
      label: 'WindStreamline.renderBg0',
      layout: this._renderBgl0!,
      entries: [
        { binding: 0, resource: { buffer: this._renderUbo! } },
        { binding: 1, resource: { buffer: this._headsBuf } },
        { binding: 2, resource: { buffer: this._trailsBuf } },
      ],
    });
  }

  private async _compileAndAllocate(
    colorFormat: GPUTextureFormat,
    depthFormat: GPUTextureFormat | undefined,
    initialCount: number
  ): Promise<void> {
    const device = this._backend.device;
    if (this._computeModule === undefined) {
      const mod = device.createShaderModule({
        label: 'WindStreamline.compute',
        code: WIND_STREAMLINE_COMPUTE_WGSL,
      });
      if (typeof mod.getCompilationInfo === 'function') {
        const info = await mod.getCompilationInfo();
        const err = info.messages.find((m) => m.type === 'error');
        if (err !== undefined) {
          throw new Error(`WindStreamline compute WGSL error: ${err.message}`);
        }
      }
      if (this._destroyed) {
        return;
      }
      this._computeModule = mod;
    }

    if (this._renderModule === undefined) {
      const mod = device.createShaderModule({
        label: 'WindStreamline.render',
        code: WIND_STREAMLINE_RENDER_WGSL,
      });
      if (typeof mod.getCompilationInfo === 'function') {
        const info = await mod.getCompilationInfo();
        const err = info.messages.find((m) => m.type === 'error');
        if (err !== undefined) {
          throw new Error(`WindStreamline render WGSL error: ${err.message}`);
        }
      }
      if (this._destroyed) {
        return;
      }
      this._renderModule = mod;
    }

    if (this._computeBgl0 === undefined) {
      this._computeBgl0 = device.createBindGroupLayout({
        label: 'WindStreamline.compute.bgl0',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.COMPUTE,
            buffer: { type: 'uniform', minBindingSize: SIM_UBO_BYTES },
          },
          { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
          { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
        ],
      });
      this._renderBgl0 = device.createBindGroupLayout({
        label: 'WindStreamline.render.bgl0',
        entries: [
          {
            binding: 0,
            visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
            buffer: { type: 'uniform', minBindingSize: RENDER_UBO_BYTES },
          },
          { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
          { binding: 2, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        ],
      });
      this._simUbo = this._backend.createBufferResource({
        label: 'WindStreamline.simUbo',
        size: SIM_UBO_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this._renderUbo = this._backend.createBufferResource({
        label: 'WindStreamline.renderUbo',
        size: RENDER_UBO_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }

    if (this._computePipeline === undefined) {
      const windBgl = this._hub.getBindGroupLayout('compute');
      const computePl = device.createPipelineLayout({
        label: 'WindStreamline.compute.pl',
        bindGroupLayouts: [this._computeBgl0, windBgl],
      });
      this._computePipeline = await device.createComputePipelineAsync({
        label: 'WindStreamline.compute.pipeline',
        layout: computePl,
        compute: { module: this._computeModule, entryPoint: 'stepStreamlines' },
      });
    }

    const key = `${colorFormat}|${depthFormat ?? 'none'}`;
    if (!this._renderPipelines.has(key) && !this._destroyed) {
      const renderPl = device.createPipelineLayout({
        label: 'WindStreamline.render.pl',
        bindGroupLayouts: [this._renderBgl0!],
      });
      const renderPipe = await device.createRenderPipelineAsync({
        label: `WindStreamline.render.pipeline.${key}`,
        layout: renderPl,
        vertex: { module: this._renderModule, entryPoint: 'vsStreamlineRibbon' },
        fragment: {
          module: this._renderModule,
          entryPoint: 'fsStreamlineRibbon',
          targets: [
            {
              format: colorFormat,
              blend: {
                color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
              },
            },
          ],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        ...(depthFormat === undefined
          ? {}
          : {
              depthStencil: {
                format: depthFormat,
                depthWriteEnabled: false,
                depthCompare: 'greater-equal',
              },
            }),
      });
      if (!this._destroyed) {
        this._renderPipelines.set(key, renderPipe);
      }
    }

    if (!this._destroyed) {
      this._ensureStreamlineBuffers(initialCount);
    }
  }
}
