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
const UNIFORM_STRIDE_BYTES = 256; // WebGPU minUniformBufferOffsetAlignment = 256 for burst slots
const UNIFORM_SLOT_COUNT = 5; // Up to 4 burst quadrants on one cascade + 1 steady quadrant on the other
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
  // 5 aligned 256-byte uniform slots: 4 burst quadrants on one cascade + 1 normal quadrant on the other.
  private readonly _uniformSlab = new Float32Array((UNIFORM_STRIDE_BYTES / 4) * UNIFORM_SLOT_COUNT);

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

  // Committed state (updated strictly on accepted submit in settleFrame)
  private _prevC0CellE = NaN;
  private _prevC0CellN = NaN;
  private _prevC1CellE = NaN;
  private _prevC1CellN = NaN;
  private _prevLightX = NaN;
  private _prevLightY = NaN;
  private _prevLightZ = NaN;
  private _prevLowCov = NaN;
  private _prevMidCov = NaN;
  private _prevWindWorldE = NaN;
  private _prevWindWorldN = NaN;
  private _prevMidPhaseX = NaN;
  private _prevMidPhaseY = NaN;
  private _prevConfigSig = NaN;
  private _prevFieldGen = -1;
  private _invalidated = true;
  private _quadrantCursor = 0;
  private _cleanQuadrants = 0;

  // Staged per-frame dispatch mode: 0 = skip (strict static), 1 = steady 1q both, 2 = full 4q both, 3 = burst C0 + 1q C1, 4 = burst C1 + 1q C0
  private _dispatchMode: 0 | 1 | 2 | 3 | 4 = 0;
  private _stagedC0CellE = 0;
  private _stagedC0CellN = 0;
  private _stagedC1CellE = 0;
  private _stagedC1CellN = 0;
  private _stagedLightX = 0;
  private _stagedLightY = 0;
  private _stagedLightZ = 0;
  private _stagedLowCov = 0;
  private _stagedMidCov = 0;
  private _stagedWindWorldE = 0;
  private _stagedWindWorldN = 0;
  private _stagedMidPhaseX = 0;
  private _stagedMidPhaseY = 0;
  private _stagedConfigSig = 0;
  private _stagedFieldGen = -1;
  private _stagedDirty = false;
  private _stagedEncoded = false;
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

  /** True when the current captured frame has an actual GPU shadow dispatch staged. */
  get hasWork(): boolean {
    return this._active && this._dispatchMode !== 0;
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
    this._invalidated = true;
    this._cleanQuadrants = 0;
  }

  /** Capture world-snapped, rotation-invariant dual-cascade shadow bounds and checkerboard state. */
  captureFrame(configuration: CloudConfiguration): void {
    if (this._destroyed || this._uniformBuf === undefined) {
      return;
    }
    const coords = this._scenePass.coordinates;
    const cu = coords.cloudUniforms;
    const lowEnabled =
      configuration.enabled && configuration.lowLayerEnabled && configuration.coverage > 0.005;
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
    // Shift Cascade 0 & Cascade 1 up-sun strictly along solar azimuth so 8..26 km sunset cloud gaps
    // casting crepuscular rays toward the observer fall directly inside high-resolution Cascade 0.
    const dhMid = Math.max(0, this._cloudTopM - 0.5 * (coords.altitudeMetres + this._cloudBaseM));
    const sunShift0 =
      lHoriz > 1e-4 && lMu > -0.02
        ? Math.min(this._nearSpanMetres * 0.42, (dhMid / Math.max(0.095, lMu)) * 0.72)
        : 0;
    const sunShift1 =
      lHoriz > 1e-4 && lMu > -0.02
        ? Math.min(this._farSpanMetres * 0.25, (dhMid / Math.max(0.080, lMu)) * 0.85)
        : 0;
    const biasE0 = lHoriz > 1e-4 ? (lE / lHoriz) * sunShift0 : 0;
    const biasN0 = lHoriz > 1e-4 ? (lN / lHoriz) * sunShift0 : 0;
    const biasE1 = lHoriz > 1e-4 ? (lE / lHoriz) * sunShift1 : 0;
    const biasN1 = lHoriz > 1e-4 ? (lN / lHoriz) * sunShift1 : 0;

    // Snap world origins to 2-texel multiples so 2x2 checkerboard parity stays locked to world coordinates.
    const step0 = (this._nearSpanMetres / this._size) * 2;
    const step1 = (this._farSpanMetres / this._size) * 2;
    let cellE0 = Math.round((coords.worldAnchorEastMetres + biasE0) / step0);
    let cellN0 = Math.round((coords.worldAnchorNorthMetres + biasN0) / step0);
    let cellE1 = Math.round((coords.worldAnchorEastMetres + biasE1) / step1);
    let cellN1 = Math.round((coords.worldAnchorNorthMetres + biasN1) / step1);

    this._c0CenterEastM = cellE0 * step0 - coords.worldAnchorEastMetres;
    this._c0CenterNorthM = cellN0 * step0 - coords.worldAnchorNorthMetres;
    this._c1CenterEastM = cellE1 * step1 - coords.worldAnchorEastMetres;
    this._c1CenterNorthM = cellN1 * step1 - coords.worldAnchorNorthMetres;

    const lightDot = Number.isFinite(this._prevLightX)
      ? lx * this._prevLightX + ly * this._prevLightY + lz * this._prevLightZ
      : 0;
    // Actual world-space wind displacement from cloudFlow.xz (indices 96/98 in ref metres * horizontalScale).
    const horizScale = Math.max(0.5, configuration.horizontalScale);
    const windWorldE = (cu[96] ?? 0) * horizScale;
    const windWorldN = (cu[98] ?? 0) * horizScale;
    const windDeltaM = Number.isFinite(this._prevWindWorldE)
      ? Math.hypot(windWorldE - this._prevWindWorldE, windWorldN - this._prevWindWorldN)
      : 1e9;
    const midPhaseX = shellData?.[midOff + 8] ?? 0;
    const midPhaseY = shellData?.[midOff + 9] ?? 0;
    const midPhaseChanged =
      !Number.isFinite(this._prevMidPhaseX) ||
      Math.abs(midPhaseX - this._prevMidPhaseX) > 1e-6 ||
      Math.abs(midPhaseY - this._prevMidPhaseY) > 1e-6;
    const configSig =
      configuration.weatherSeed * 1e-3 +
      configuration.baseAltitudeMetres * 0.1 +
      configuration.layerDepthMetres * 0.01 +
      configuration.rainfall * 7.3 +
      configuration.extinctionScale * 3.1 +
      horizScale * 1.7;
    const fieldGen = this._scenePass.fieldGenerationSerial;

    let c0Moved = cellE0 !== this._prevC0CellE || cellN0 !== this._prevC0CellN;
    let c1Moved = cellE1 !== this._prevC1CellE || cellN1 !== this._prevC1CellN;
    const c0LargeJump =
      !Number.isFinite(this._prevC0CellE) ||
      Math.abs(cellE0 - this._prevC0CellE) > 24 ||
      Math.abs(cellN0 - this._prevC0CellN) > 24;
    const c1LargeJump =
      !Number.isFinite(this._prevC1CellE) ||
      Math.abs(cellE1 - this._prevC1CellE) > 12 ||
      Math.abs(cellN1 - this._prevC1CellN) > 12;
    const globalBurst =
      this._invalidated ||
      lightDot < 0.99985 ||
      Math.abs(configuration.coverage - this._prevLowCov) > 0.001 ||
      Math.abs(midCov - this._prevMidCov) > 0.001 ||
      Math.abs(configSig - this._prevConfigSig) > 1e-5 ||
      windDeltaM > 150.0;
    // Stagger non-burst shadow updates away from frames running a `CloudFieldCache` time-slice so
    // `fieldMs` and `cloudShadowMs` never stack into moving-camera p95/p99 tail spikes.
    const fieldBusy = !globalBurst && this._scenePass.hasFieldWork;
    if (fieldBusy && !c0LargeJump && !c1LargeJump) {
      cellE0 = this._prevC0CellE;
      cellN0 = this._prevC0CellN;
      cellE1 = this._prevC1CellE;
      cellN1 = this._prevC1CellN;
      this._c0CenterEastM = cellE0 * step0 - coords.worldAnchorEastMetres;
      this._c0CenterNorthM = cellN0 * step0 - coords.worldAnchorNorthMetres;
      this._c1CenterEastM = cellE1 * step1 - coords.worldAnchorEastMetres;
      this._c1CenterNorthM = cellN1 * step1 - coords.worldAnchorNorthMetres;
      c0Moved = false;
      c1Moved = false;
    }
    const minorDirty =
      globalBurst ||
      c0Moved ||
      c1Moved ||
      lightDot < 0.999999 ||
      windDeltaM > 0.05 ||
      midPhaseChanged ||
      fieldGen !== this._prevFieldGen;

    this._stagedC0CellE = cellE0;
    this._stagedC0CellN = cellN0;
    this._stagedC1CellE = cellE1;
    this._stagedC1CellN = cellN1;
    this._stagedLightX = lx;
    this._stagedLightY = ly;
    this._stagedLightZ = lz;
    this._stagedLowCov = configuration.coverage;
    this._stagedMidCov = midCov;
    this._stagedWindWorldE = windWorldE;
    this._stagedWindWorldN = windWorldN;
    this._stagedMidPhaseX = midPhaseX;
    this._stagedMidPhaseY = midPhaseY;
    this._stagedConfigSig = configSig;
    this._stagedFieldGen = fieldGen;
    this._stagedDirty = minorDirty;
    this._stagedEncoded = false;

    if (!this._active) {
      this._dispatchMode = 0;
      return;
    }

    // Reserve full 4-quadrant bursts (`mode = 2/3/4`) strictly for teleports (`> 187 m` jump) or global
    // weather/sun cuts; normal continuous camera glide (`1..2` cell snap = 93.75 m, smaller than the 150 m
    // solar penumbra filter) refreshes smoothly across 4 checkerboard frames (`0.22 ms/frame`, zero 1.1ms p95 spikes!).
    if (globalBurst || (c0LargeJump && c1LargeJump)) {
      this._dispatchMode = 2;
    } else if (c0LargeJump) {
      this._dispatchMode = 3;
    } else if (c1LargeJump) {
      this._dispatchMode = 4;
    } else if (!fieldBusy && (minorDirty || this._cleanQuadrants < 16)) {
      this._dispatchMode = 1;
    } else {
      // Strictly static steady-state: all 8 cascade-quadrant slices are freshly committed and zero inputs drifted.
      this._dispatchMode = 0;
      return;
    }

    const packSlot = (
      slotIdx: number,
      ox: number,
      oy: number,
      stepPhase: number,
      baseLayer: number
    ): void => {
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
      u[base + 17] = midPhaseX; // phaseX
      u[base + 18] = midPhaseY; // phaseY
      u[base + 19] = shellData?.[midOff + 7] ?? 0; // texSlot
      u[base + 20] = shellData?.[midOff + 20] ?? 1.0; // tauScaleA
      u[base + 21] = shellData?.[midOff + 23] ?? 1.0; // layerGain
      u[base + 22] = shellData?.[midOff + 27] ?? 0; // channelIdx
      u[base + 23] = midFlags;
      u[base + 24] = shellData?.[midOff + 10] ?? 1.0; // obsSecLat
      u[base + 25] = shellData?.[midOff + 76] ?? 1.0; // cosYaw
      u[base + 26] = shellData?.[midOff + 77] ?? 0.0; // sinYaw
      u[base + 27] = shellData?.[midOff + 5] ?? 0.0; // macroInvPeriod
      // 7: quadrantCtrl (ox, oy, uniform Bayer phase, baseLayer: 0 or 1)
      u[base + 28] = ox;
      u[base + 29] = oy;
      u[base + 30] = stepPhase;
      u[base + 31] = baseLayer;
    };

    if (this._dispatchMode === 2) {
      for (let q = 0; q < 4; q++) {
        const [ox, oy, phase] = BAYER_QUADRANTS[q]!;
        packSlot(q, ox, oy, phase, 0);
      }
      this._backend.device.queue.writeBuffer(
        this._uniformBuf,
        0,
        this._uniformSlab.subarray(0, (UNIFORM_STRIDE_BYTES / 4) * 4)
      );
    } else if (this._dispatchMode === 3 || this._dispatchMode === 4) {
      // Independent cascade burst: 4 quadrants on the shifted cascade + 1 steady quadrant on the unshifted cascade (-37.5% work).
      const burstLayer = this._dispatchMode === 3 ? 0 : 1;
      const steadyLayer = this._dispatchMode === 3 ? 1 : 0;
      for (let q = 0; q < 4; q++) {
        const [ox, oy, phase] = BAYER_QUADRANTS[q]!;
        packSlot(q, ox, oy, phase, burstLayer);
      }
      const [oxS, oyS, phaseS] = BAYER_QUADRANTS[this._quadrantCursor & 3]!;
      packSlot(4, oxS, oyS, phaseS, steadyLayer);
      this._backend.device.queue.writeBuffer(this._uniformBuf, 0, this._uniformSlab);
    } else {
      const [ox, oy, phase] = BAYER_QUADRANTS[(this._quadrantCursor >> 2) & 3]!;
      const singleLayer = this._quadrantCursor & 1;
      const yHalf = (this._quadrantCursor >> 1) & 1;
      const halfWg = Math.ceil(Math.ceil(this._size / 2) / 8);
      const halfWgY = Math.ceil(halfWg / 2);
      const yGidOff = yHalf * halfWgY * 8;
      packSlot(0, ox, oy, phase, singleLayer + yGidOff * 2);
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
    if (
      this._destroyed ||
      !this._active ||
      this._pipeline?.pipeline === undefined ||
      this._outGroup === undefined
    ) {
      return;
    }
    this._scenePass.encodeFieldUpdate(encoder, fieldTimestampWrites);
    if (this._dispatchMode === 0) {
      return;
    }
    const label =
      this._dispatchMode === 2
        ? 'MapZeta cloud shadow dual-cascade burst'
        : this._dispatchMode === 3 || this._dispatchMode === 4
          ? 'MapZeta cloud shadow single-cascade burst'
          : 'MapZeta cloud shadow 2x2 update';
    const pass = encoder.beginComputePass({
      label,
      ...(timestampWrites !== undefined ? { timestampWrites } : {}),
    });
    try {
      pass.setPipeline(this._pipeline.pipeline);
      pass.setBindGroup(0, this._scenePass.sharedGroup);
      pass.setBindGroup(1, this._scenePass.activeMaterialGroup);
      pass.setBindGroup(3, this._emptyGroup!.bindGroup!);
      const halfWg = Math.ceil(Math.ceil(this._size / 2) / 8);
      if (this._dispatchMode === 2) {
        // Dispatch all 4 Bayer quadrants across both cascades inside one compute pass.
        for (let q = 0; q < 4; q++) {
          pass.setBindGroup(2, this._outGroup.bindGroup!, [q * UNIFORM_STRIDE_BYTES]);
          pass.dispatchWorkgroups(halfWg, halfWg, 2);
        }
      } else if (this._dispatchMode === 3 || this._dispatchMode === 4) {
        // 4 quadrants on shifted cascade + 1 quadrant on unshifted cascade (5 slices vs 8).
        for (let q = 0; q < 4; q++) {
          pass.setBindGroup(2, this._outGroup.bindGroup!, [q * UNIFORM_STRIDE_BYTES]);
          pass.dispatchWorkgroups(halfWg, halfWg, 1);
        }
        pass.setBindGroup(2, this._outGroup.bindGroup!, [4 * UNIFORM_STRIDE_BYTES]);
        pass.dispatchWorkgroups(halfWg, halfWg, 1);
      } else {
        // Time-slice steady checkerboard refresh to 1 half-quadrant slice per frame (`0.03..0.12 ms` vs `0.28..0.48 ms`),
        // eliminating Near-Cascade-0 shadow spikes on dense moving cloud scenes (`incloud_1450m_moving`, `sunset_280m_moving`).
        const halfWgY = Math.ceil(halfWg / 2);
        pass.setBindGroup(2, this._outGroup.bindGroup!, [0]);
        pass.dispatchWorkgroups(halfWg, halfWgY, 1);
      }
      this._stagedEncoded = true;
    } finally {
      pass.end();
    }
  }

  /** Commit shadow refresh state strictly on accepted queue submission so discarded frames never skip work. */
  settleFrame(accepted: boolean): void {
    const mode = this._dispatchMode;
    const encoded = this._stagedEncoded;
    this._stagedEncoded = false;
    if (!accepted || !encoded || mode === 0) {
      return;
    }
    this._prevC0CellE = this._stagedC0CellE;
    this._prevC0CellN = this._stagedC0CellN;
    this._prevC1CellE = this._stagedC1CellE;
    this._prevC1CellN = this._stagedC1CellN;
    this._prevLightX = this._stagedLightX;
    this._prevLightY = this._stagedLightY;
    this._prevLightZ = this._stagedLightZ;
    this._prevLowCov = this._stagedLowCov;
    this._prevMidCov = this._stagedMidCov;
    this._prevWindWorldE = this._stagedWindWorldE;
    this._prevWindWorldN = this._stagedWindWorldN;
    this._prevMidPhaseX = this._stagedMidPhaseX;
    this._prevMidPhaseY = this._stagedMidPhaseY;
    this._prevConfigSig = this._stagedConfigSig;
    this._prevFieldGen = this._stagedFieldGen;
    this._invalidated = false;
    if (mode === 2) {
      this._cleanQuadrants = 16;
    } else if (mode === 3 || mode === 4) {
      this._quadrantCursor = (this._quadrantCursor + 1) & 15;
      this._cleanQuadrants = 1;
    } else {
      this._quadrantCursor = (this._quadrantCursor + 1) & 15;
      this._cleanQuadrants = this._stagedDirty ? 1 : Math.min(16, this._cleanQuadrants + 1);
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
      label: `MapZeta cloud shadow uniforms (${UNIFORM_SLOT_COUNT}x256B)`,
      size: UNIFORM_STRIDE_BYTES * UNIFORM_SLOT_COUNT,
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

    const code = [scatteringUtilsCode, cloudSceneCommonCode, cloudFieldCoreCode, cloudShadowMapCode].join(
      '\n'
    );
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
