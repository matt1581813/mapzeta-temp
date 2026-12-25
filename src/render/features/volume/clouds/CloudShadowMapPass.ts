/**
 * Dual-cascade (near 20 km + far 68 km) cloud-top-anchored 4-band CloudShadowMap compute pass.
 *
 * Output `rgba16float` 2D array (layer 0 = near cascade, layer 1 = far 360° cascade):
 *   R = tau([0.667, 1.0]), G = tau([0.333, 1.0]), B = tau([0.0, 1.0]), A = tauMid.
 *
 * Uses world-locked 2-texel snapping (zero camera-rotation sweep!) and 2x2 checkerboard updates
 * with uniform per-quadrant Bayer step phases (100% warp coherence, ~0.07 ms steady-state).
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import {
  resolveCloudShaderTier,
  type CloudConfiguration,
  type CloudQualityProfile,
} from '../../../../shared/volume/Clouds.js';
import { CLOUD_HIGH_SHELL_HEADER_FLOATS } from './CloudShellUniforms.js';
import type { CloudEnvironmentGeneration } from './CloudEnvironment.js';
import type { CloudScenePass } from './CloudScenePass.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import scatteringUtilsCode from '../../../gpu/shaderLibrary/scatteringUtils.wgsl';
import cloudSceneCommonCode from './shaders/cloudSceneCommon.wgsl';
import cloudFieldCoreCode from './shaders/cloudFieldCore.wgsl';
import cloudShadowMapCode from './shaders/cloudShadowMap.wgsl';

const SHADOW_UNIFORM_FLOATS = 32;
const SHADOW_UNIFORM_BYTES = SHADOW_UNIFORM_FLOATS * 4;
const UNIFORM_STRIDE_BYTES = 256; // WebGPU minUniformBufferOffsetAlignment = 256 for 4-quadrant burst!
const BAYER_QUADRANTS: readonly (readonly [number, number, number])[] = [
  [0, 0, 0.125],
  [1, 1, 0.375],
  [1, 0, 0.625],
  [0, 1, 0.875],
];

/** Read-only per-frame dual-cascade cloud shadow snapshot borrowed by Froxel & AtmosphereComposite. */
export interface CloudShadowSnapshot {
  readonly view: GPUTextureView;
  readonly active: boolean;
  readonly nearCenterEastMetres: number;
  readonly nearCenterNorthMetres: number;
  readonly nearSpanMetres: number;
  readonly farCenterEastMetres: number;
  readonly farCenterNorthMetres: number;
  readonly farSpanMetres: number;
  readonly cloudBaseAltitudeMetres: number;
  readonly cloudTopAltitudeMetres: number;
}

export interface CloudShadowMapPassOptions {
  readonly backend: WebGPUBackend;
  readonly generation: CloudEnvironmentGeneration;
  readonly scenePass: CloudScenePass;
  readonly getHighShellUniforms: () => Float32Array | undefined;
  readonly cloudProfile: CloudQualityProfile;
  readonly size: number;
  readonly nearSpanMetres: number;
  readonly farSpanMetres: number;
  readonly signal: AbortSignal;
}

export class CloudShadowMapPass {
  private readonly _backend: WebGPUBackend;
  private readonly _generation: CloudEnvironmentGeneration;
  private readonly _scenePass: CloudScenePass;
  private readonly _getHighShellUniforms: () => Float32Array | undefined;
  private readonly _cloudProfile: CloudQualityProfile;
  private readonly _size: number;
  private readonly _nearSpanMetres: number;
  private readonly _farSpanMetres: number;
  // 4 aligned 256-byte uniform slots so a 4-quadrant full burst writes all 4 quadrants cleanly before encode.
  private readonly _uniformSlab = new Float32Array((UNIFORM_STRIDE_BYTES / 4) * 4);

  private _texture: GPUTexture | undefined;
  private _view: GPUTextureView | undefined;
  private _uniformBuf: GPUBuffer | undefined;
  private _module: ShaderModuleHandle | undefined;
  private _pipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private _outGroup: BindGroupRecord | undefined;
  private _emptyGroup: BindGroupRecord | undefined;

  private _c0CenterEastM = 0;
  private _c0CenterNorthM = 0;
  private _c1CenterEastM = 0;
  private _c1CenterNorthM = 0;
  private _cloudBaseM = 950;
  private _cloudTopM = 2100;
  private _active = false;

  private _prevC0CellE = NaN;
  private _prevC0CellN = NaN;
  private _prevC1CellE = NaN;
  private _prevC1CellN = NaN;
  private _prevLightX = NaN;
  private _prevLightY = NaN;
  private _prevLightZ = NaN;
  private _prevLowCov = NaN;
  private _prevMidCov = NaN;
  private _prevWindPhaseX = NaN;
  private _prevWindPhaseY = NaN;
  private _fullRefresh = true;
  private _quadrantCursor = 0;
  private _destroyed = false;

  private constructor(options: CloudShadowMapPassOptions) {
    this._backend = options.backend;
    this._generation = options.generation;
    this._scenePass = options.scenePass;
    this._getHighShellUniforms = options.getHighShellUniforms;
    this._cloudProfile = options.cloudProfile;
    this._size = options.size;
    this._nearSpanMetres = options.nearSpanMetres;
    this._farSpanMetres = options.farSpanMetres;
  }

  static async create(options: CloudShadowMapPassOptions): Promise<CloudShadowMapPass> {
    const pass = new CloudShadowMapPass(options);
    try {
      await pass._prepare(options.signal);
      return pass;
    } catch (error) {
      pass.destroy();
      throw error;
    }
  }

  get view(): GPUTextureView {
    return this._view!;
  }

  get snapshot(): CloudShadowSnapshot {
    return {
      view: this._view!,
      active: this._active,
      nearCenterEastMetres: this._c0CenterEastM,
      nearCenterNorthMetres: this._c0CenterNorthM,
      nearSpanMetres: this._nearSpanMetres,
      farCenterEastMetres: this._c1CenterEastM,
      farCenterNorthMetres: this._c1CenterNorthM,
      farSpanMetres: this._farSpanMetres,
      cloudBaseAltitudeMetres: this._cloudBaseM,
      cloudTopAltitudeMetres: this._cloudTopM,
    };
  }

  invalidate(): void {
    this._fullRefresh = true;
  }

  /** Capture world-snapped, rotation-invariant dual-cascade shadow bounds and checkerboard state. */
  captureFrame(configuration: CloudConfiguration): void {
    if (this._destroyed || this._uniformBuf === undefined) {
      return;
    }
    const coords = this._scenePass.coordinates;
    const cu = coords.cloudUniforms;
    const lowEnabled = configuration.enabled && configuration.lowLayerEnabled && configuration.coverage > 0.005;
    const shellData = this._getHighShellUniforms();
    const midOff = CLOUD_HIGH_SHELL_HEADER_FLOATS;
    const midFlags = shellData !== undefined ? Math.round(shellData[midOff + 6] ?? 0) : 0;
    const midCov = shellData?.[midOff + 1] ?? 0;
    const midActive =
      configuration.enabled && shellData !== undefined && (midFlags & 32) !== 0 && midCov > 0.005;
    this._active = lowEnabled || midActive;
    this._cloudBaseM = configuration.baseAltitudeMetres;
    this._cloudTopM = configuration.baseAltitudeMetres + configuration.layerDepthMetres;

    const east = coords.localEast;
    const north = coords.localNorth;
    const up = coords.localUp;
    const isSun = (cu[71] ?? 0) > 0;
    const lx = isSun ? cu[68]! : cu[76]!;
    const ly = isSun ? cu[69]! : cu[77]!;
    const lz = isSun ? cu[70]! : cu[78]!;
    const lE = lx * east[0] + ly * east[1] + lz * east[2];
    const lN = lx * north[0] + ly * north[1] + lz * north[2];
    const lMu = lx * up[0] + ly * up[1] + lz * up[2];
    const lHoriz = Math.hypot(lE, lN);

    // Rotation-invariant cascade centres (zero camera-yaw bias so shadows never sweep when panning!).
    // Cascade 0 shifts gently up-sun so cloud tops casting shadows toward the camera stay centered.
    const sunShift0 =
      lHoriz > 1e-4 && lMu > -0.02
        ? Math.min(this._nearSpanMetres * 0.16, Math.max(0, this._cloudTopM - coords.altitudeMetres) / Math.max(0.14, lMu) * 0.30)
        : 0;
    const biasE0 = lHoriz > 1e-4 ? (lE / lHoriz) * sunShift0 : 0;
    const biasN0 = lHoriz > 1e-4 ? (lN / lHoriz) * sunShift0 : 0;

    // Snap world origins to 2-texel multiples so 2x2 checkerboard parity stays locked to world coordinates.
    const step0 = (this._nearSpanMetres / this._size) * 2;
    const step1 = (this._farSpanMetres / this._size) * 2;
    const cellE0 = Math.round((coords.worldAnchorEastMetres + biasE0) / step0);
    const cellN0 = Math.round((coords.worldAnchorNorthMetres + biasN0) / step0);
    const cellE1 = Math.round(coords.worldAnchorEastMetres / step1);
    const cellN1 = Math.round(coords.worldAnchorNorthMetres / step1);

    this._c0CenterEastM = cellE0 * step0 - coords.worldAnchorEastMetres;
    this._c0CenterNorthM = cellN0 * step0 - coords.worldAnchorNorthMetres;
    this._c1CenterEastM = cellE1 * step1 - coords.worldAnchorEastMetres;
    this._c1CenterNorthM = cellN1 * step1 - coords.worldAnchorNorthMetres;

    const lightDot = Number.isFinite(this._prevLightX)
      ? lx * this._prevLightX + ly * this._prevLightY + lz * this._prevLightZ
      : 0;
    const windX = cu[40] ?? 0;
    const windY = cu[41] ?? 0;
    const needFull =
      this._fullRefresh ||
      cellE0 !== this._prevC0CellE ||
      cellN0 !== this._prevC0CellN ||
      cellE1 !== this._prevC1CellE ||
      cellN1 !== this._prevC1CellN ||
      lightDot < 0.99985 ||
      Math.abs(configuration.coverage - this._prevLowCov) > 0.001 ||
      Math.abs(midCov - this._prevMidCov) > 0.001 ||
      Math.hypot(windX - this._prevWindPhaseX, windY - this._prevWindPhaseY) > 150.0;

    this._fullRefresh = needFull;
    this._prevC0CellE = cellE0;
    this._prevC0CellN = cellN0;
    this._prevC1CellE = cellE1;
    this._prevC1CellN = cellN1;
    this._prevLightX = lx;
    this._prevLightY = ly;
    this._prevLightZ = lz;
    this._prevLowCov = configuration.coverage;
    this._prevMidCov = midCov;
    if (needFull) {
      this._prevWindPhaseX = windX;
      this._prevWindPhaseY = windY;
    }

    const packSlot = (slotIdx: number, ox: number, oy: number, stepPhase: number): void => {
      const base = slotIdx * (UNIFORM_STRIDE_BYTES / 4);
      const u = this._uniformSlab;
      // 0: c0OriginSpan
      u[base + 0] = this._c0CenterEastM;
      u[base + 1] = this._c0CenterNorthM;
      u[base + 2] = this._nearSpanMetres;
      u[base + 3] = 1.0 / this._nearSpanMetres;
      // 1: c1OriginSpan
      u[base + 4] = this._c1CenterEastM;
      u[base + 5] = this._c1CenterNorthM;
      u[base + 6] = this._farSpanMetres;
      u[base + 7] = 1.0 / this._farSpanMetres;
      // 2: gridCtrl
      u[base + 8] = this._size;
      u[base + 9] = 1.0 / this._size;
      u[base + 10] = lowEnabled ? 1.0 : 0.0;
      u[base + 11] = midActive ? 1.0 : 0.0;
      // 3..6: mid-shell slot 0 metadata mirrored from CloudHighShellUniforms
      u[base + 12] = shellData?.[midOff + 0] ?? 5400; // midAltM
      u[base + 13] = midCov;
      u[base + 14] = shellData?.[midOff + 2] ?? 0; // midDenScale
      u[base + 15] = shellData?.[midOff + 3] ?? 0; // midKernel
      u[base + 16] = shellData?.[midOff + 4] ?? 0; // invPeriod
      u[base + 17] = shellData?.[midOff + 8] ?? 0; // phaseX
      u[base + 18] = shellData?.[midOff + 9] ?? 0; // phaseY
      u[base + 19] = shellData?.[midOff + 7] ?? 0; // texSlot
      u[base + 20] = shellData?.[midOff + 20] ?? 1.0; // tauScaleA
      u[base + 21] = shellData?.[midOff + 23] ?? 1.0; // layerGain
      u[base + 22] = shellData?.[midOff + 27] ?? 0; // channelIdx
      u[base + 23] = midFlags;
      u[base + 24] = shellData?.[midOff + 10] ?? 1.0; // obsSecLat
      u[base + 25] = shellData?.[midOff + 76] ?? 1.0; // cosYaw
      u[base + 26] = shellData?.[midOff + 77] ?? 0.0; // sinYaw
      u[base + 27] = shellData?.[midOff + 5] ?? 0.0; // macroInvPeriod
      // 7: quadrantCtrl (ox, oy, uniform Bayer phase, stride = 2)
      u[base + 28] = ox;
      u[base + 29] = oy;
      u[base + 30] = stepPhase;
      u[base + 31] = 2.0;
    };

    if (needFull) {
      for (let q = 0; q < 4; q++) {
        const [ox, oy, phase] = BAYER_QUADRANTS[q]!;
        packSlot(q, ox, oy, phase);
      }
      this._backend.device.queue.writeBuffer(this._uniformBuf, 0, this._uniformSlab);
    } else {
      const [ox, oy, phase] = BAYER_QUADRANTS[this._quadrantCursor & 3]!;
      packSlot(0, ox, oy, phase);
      this._backend.device.queue.writeBuffer(
        this._uniformBuf,
        0,
        this._uniformSlab.subarray(0, SHADOW_UNIFORM_FLOATS)
      );
    }
  }

  encode(
    encoder: GPUCommandEncoder,
    timestampWrites?: GPUComputePassTimestampWrites,
    fieldTimestampWrites?: GPUComputePassTimestampWrites
  ): void {
    if (this._destroyed || !this._active || this._pipeline?.pipeline === undefined || this._outGroup === undefined) {
      return;
    }
    this._scenePass.encodeFieldUpdate(encoder, fieldTimestampWrites);
    const pass = encoder.beginComputePass({
      label: this._fullRefresh ? 'MapZeta cloud shadow dual-cascade burst' : 'MapZeta cloud shadow 2x2 update',
      ...(timestampWrites !== undefined ? { timestampWrites } : {}),
    });
    try {
      pass.setPipeline(this._pipeline.pipeline);
      pass.setBindGroup(0, this._scenePass.sharedGroup);
      pass.setBindGroup(1, this._scenePass.activeMaterialGroup);
      pass.setBindGroup(3, this._emptyGroup!.bindGroup!);
      const halfWg = Math.ceil(Math.ceil(this._size / 2) / 8);
      if (this._fullRefresh) {
        // Dispatch all 4 Bayer quadrants inside one compute pass (preserves 100% warp coherence!).
        for (let q = 0; q < 4; q++) {
          pass.setBindGroup(2, this._outGroup.bindGroup!, [q * UNIFORM_STRIDE_BYTES]);
          pass.dispatchWorkgroups(halfWg, halfWg, 2);
        }
        this._fullRefresh = false;
      } else {
        pass.setBindGroup(2, this._outGroup.bindGroup!, [0]);
        pass.dispatchWorkgroups(halfWg, halfWg, 2);
        this._quadrantCursor = (this._quadrantCursor + 1) & 3;
      }
    } finally {
      pass.end();
    }
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const b = this._backend;
    for (const g of [this._outGroup, this._emptyGroup]) {
      if (g !== undefined) {
        b.bindGroups.release(g);
        if (b.bindGroups.getReferenceCount(g.key) === 0) {
          b.bindGroups.invalidate(g.key);
        }
      }
    }
    this._outGroup = undefined;
    this._emptyGroup = undefined;
    if (this._pipeline !== undefined) {
      b.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    if (this._module !== undefined) {
      b.shaderCompiler.release(this._module);
      this._module = undefined;
    }
    if (!b.destroyed) {
      if (this._uniformBuf !== undefined) {
        b.releaseBufferResource(this._uniformBuf);
      }
      if (this._texture !== undefined) {
        b.releaseTextureResource(this._texture);
      }
    }
    this._uniformBuf = undefined;
    this._texture = undefined;
    this._view = undefined;
  }

  private async _prepare(signal: AbortSignal): Promise<void> {
    const b = this._backend;
    const CS = GPUShaderStage.COMPUTE;
    signal.throwIfAborted();

    this._texture = b.createTextureResource({
      label: `MapZeta dual-cascade cloud shadow ${this._size}x${this._size}x2`,
      size: [this._size, this._size, 2],
      dimension: '2d',
      format: 'rgba16float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._view = b.createTextureView(this._texture, { dimension: '2d-array', arrayLayerCount: 2 });
    this._uniformBuf = b.createBufferResource({
      label: 'MapZeta cloud shadow uniforms (4x256B)',
      size: UNIFORM_STRIDE_BYTES * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const [outLayout, emptyLayout] = await Promise.all([
      b.bindGroupLayouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: CS,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: SHADOW_UNIFORM_BYTES },
          },
          {
            binding: 1,
            visibility: CS,
            storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d-array' },
          },
          { binding: 2, visibility: CS, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        ],
      }),
      b.bindGroupLayouts.getOrCreate({ entries: [] }),
    ]);
    signal.throwIfAborted();

    const code = [scatteringUtilsCode, cloudSceneCommonCode, cloudFieldCoreCode, cloudShadowMapCode].join('\n');
    const source = await createShaderSource({
      id: `mapzeta/clouds/shadowMapDual/${this._cloudProfile.quality}`,
      stage: 'compute',
      code,
      entryPoints: ['cloudShadowMapMain'],
    });
    this._module = await b.shaderCompiler.acquireModule({ source });
    signal.throwIfAborted();

    const pipelineLayout = await b.pipelineLayouts.getOrCreate([
      this._scenePass.sharedLayout,
      this._scenePass.materialLayout,
      outLayout,
      emptyLayout,
    ]);
    const tier = resolveCloudShaderTier(this._cloudProfile.quality);
    this._pipeline = await b.pipelineCompiler.acquireCompute({
      layout: pipelineLayout,
      compute: {
        module: this._module,
        entryPoint: 'cloudShadowMapMain',
        constants: {
          lcGridSize: this._cloudProfile.fieldGridSize,
          lcNearCount: this._cloudProfile.fieldNearSlices,
          lcFarCount: this._cloudProfile.fieldFarSlices,
          lcTier: tier,
        },
      },
    });
    signal.throwIfAborted();

    const [outGroup, emptyGroup] = await Promise.all([
      b.bindGroups.getOrCreate({
        layout: outLayout,
        bindings: [
          {
            binding: 0,
            resource: b.resources.get(this._uniformBuf),
            staticOffset: 0,
            staticSize: SHADOW_UNIFORM_BYTES,
          },
          { binding: 1, resource: b.resources.get(this._view) },
          { binding: 2, resource: b.resources.get(this._generation.resources.shellAtlasArrayView) },
        ],
      }),
      b.bindGroups.getOrCreate({ layout: emptyLayout, bindings: [] }),
    ]);
    this._outGroup = outGroup;
    this._emptyGroup = emptyGroup;
    signal.throwIfAborted();
  }
}
