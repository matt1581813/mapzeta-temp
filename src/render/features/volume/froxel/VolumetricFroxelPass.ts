/**
 * Scene-Worker unified 3D Froxel volumetric fog & crepuscular ray compute pass.
 *
 * Encodes `volumetricFroxelInject` (energy-conserving global/local turbulent fog + causal dual-cascade
 * cloud shadow + long-range jittered screen-space mountain occlusion + exact 3D temporal reprojection)
 * followed by `volumetricFroxelAccumulate`, then exposes a compact read-only consumer contract
 * (`integratedView`, `cloudShadowView`, `sampleUniformBuffer`, `sampleLayout`, `sampleGroup`) consumed
 * by `AtmosphereComposite`, `CloudHighShellPass`, and `CloudScenePass` silhouette override.
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import type {
  AtmosphereViewFrame,
  AtmosphereViewRenderer,
} from '../../environment/atmosphere/AtmosphereViewRenderer.js';
import type { NaturalLightSnapshot } from '../../environment/lighting/NaturalLightingState.js';
import {
  resolveVolumetricFroxelProfile,
  type VolumetricFogConfiguration,
  type VolumetricFroxelProfile,
} from '../../../../shared/volume/VolumetricFog.js';
import type { CloudShadowSnapshot } from '../clouds/CloudShadowMapPass.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import scatteringUtilsCode from '../../../gpu/shaderLibrary/scatteringUtils.wgsl';
import { VolumetricFroxelHistory } from './VolumetricFroxelHistory.js';
import {
  VOLUMETRIC_FROXEL_SAMPLE_BYTES,
  VOLUMETRIC_FROXEL_UNIFORM_BYTES,
  VolumetricFroxelUniforms,
} from './VolumetricFroxelUniforms.js';
import injectCode from './shaders/volumetricFroxelInject.wgsl';
import accumulateCode from './shaders/volumetricFroxelAccumulate.wgsl';

export interface VolumetricFroxelPassOptions {
  readonly backend: WebGPUBackend;
  readonly atmosphereView: AtmosphereViewRenderer;
  readonly resolved: ResolvedAtmosphere;
  readonly depth: SceneDepthSnapshot;
  readonly profile: VolumetricFroxelProfile;
  readonly cloudShadowView?: GPUTextureView | undefined;
  readonly signal: AbortSignal;
}

/** Borrowed read-only 3D Froxel LUT + dual-cascade cloud shadow binding contract. */
export interface VolumetricFroxelConsumerBindings {
  readonly integratedView: GPUTextureView;
  readonly cloudShadowView: GPUTextureView;
  readonly sampler: GPUSampler;
  readonly sampleUniformBuffer: GPUBuffer;
  readonly sampleLayout: BindGroupLayoutRecord;
  readonly sampleGroup: GPUBindGroup;
}

export class VolumetricFroxelPass {
  readonly profile: VolumetricFroxelProfile;

  private readonly _backend: WebGPUBackend;
  private readonly _atmosphereView: AtmosphereViewRenderer;
  private readonly _resolved: ResolvedAtmosphere;
  private readonly _depth: SceneDepthSnapshot;
  private readonly _cloudShadowView: GPUTextureView | undefined;
  private readonly _history: VolumetricFroxelHistory;
  private readonly _uniforms = new VolumetricFroxelUniforms();

  private _uniformBuf: GPUBuffer | undefined;
  private _sampleUniformBuf: GPUBuffer | undefined;
  private _sampler: GPUSampler | undefined;
  private _repeatSampler: GPUSampler | undefined;
  private _injectModule: ShaderModuleHandle | undefined;
  private _accumModule: ShaderModuleHandle | undefined;
  private _injectPipe: PipelineHandle<GPUComputePipeline> | undefined;
  private _accumPipe: PipelineHandle<GPUComputePipeline> | undefined;

  private _sharedGroup: BindGroupRecord | undefined;
  private _emptyGroup: BindGroupRecord | undefined;
  private _injectGroups: readonly [BindGroupRecord, BindGroupRecord] | undefined;
  private _accumGroups: readonly [BindGroupRecord, BindGroupRecord] | undefined;
  private _sampleLayout: BindGroupLayoutRecord | undefined;
  private _sampleGroup: BindGroupRecord | undefined;

  private _captured = false;
  private _encoded = false;
  private _destroyed = false;

  private constructor(options: VolumetricFroxelPassOptions) {
    this._backend = options.backend;
    this._atmosphereView = options.atmosphereView;
    this._resolved = options.resolved;
    this._depth = options.depth;
    this._cloudShadowView = options.cloudShadowView;
    this.profile = options.profile;
    this._history = new VolumetricFroxelHistory(options.backend, options.profile);
  }

  static async create(options: VolumetricFroxelPassOptions): Promise<VolumetricFroxelPass> {
    const pass = new VolumetricFroxelPass(options);
    try {
      await pass._prepare(options.signal);
      return pass;
    } catch (error) {
      pass.destroy();
      throw error;
    }
  }

  get consumerBindings(): VolumetricFroxelConsumerBindings {
    return {
      integratedView: this._history.integratedView,
      cloudShadowView: this._cloudShadowView ?? this._history.blankShadowView,
      sampler: this._sampler!,
      sampleUniformBuffer: this._sampleUniformBuf!,
      sampleLayout: this._sampleLayout!,
      sampleGroup: this._sampleGroup!.bindGroup!,
    };
  }

  captureFrame(
    displayView: FrameView,
    atmoFrame: AtmosphereViewFrame,
    light: NaturalLightSnapshot,
    configuration: VolumetricFogConfiguration,
    simTimeSec: number,
    outputWidth: number,
    outputHeight: number,
    cloudShadow?: CloudShadowSnapshot
  ): void {
    this._captured = false;
    this._encoded = false;
    if (this._destroyed || this._uniformBuf === undefined || this._sampleUniformBuf === undefined) {
      return;
    }
    this._uniforms.capture({
      displayView,
      atmosphereView: atmoFrame.view,
      light,
      resolved: this._resolved,
      configuration,
      profile: this.profile,
      cloudShadow,
      historyValid: this._history.valid,
      simTimeSec,
      outputWidth,
      outputHeight,
    });
    const q = this._backend.device.queue;
    q.writeBuffer(this._uniformBuf, 0, this._uniforms.data);
    q.writeBuffer(this._sampleUniformBuf, 0, this._uniforms.sampleData);
    this._captured = true;
  }

  encode(encoder: GPUCommandEncoder, timestampWrites?: GPUComputePassTimestampWrites): void {
    if (
      this._destroyed ||
      !this._captured ||
      this._injectPipe?.pipeline === undefined ||
      this._accumPipe?.pipeline === undefined
    ) {
      return;
    }
    const readIdx = this._history.readIndex;
    const writeIdx = this._history.writeIndex;
    const p = this.profile;
    const pass = encoder.beginComputePass({
      label: 'MapZeta 3D Froxel volumetric fog & Tyndall',
      ...(timestampWrites !== undefined ? { timestampWrites } : {}),
    });
    try {
      pass.setPipeline(this._injectPipe.pipeline);
      pass.setBindGroup(0, this._sharedGroup!.bindGroup!);
      pass.setBindGroup(1, this._injectGroups![readIdx]!.bindGroup!);
      pass.setBindGroup(2, this._emptyGroup!.bindGroup!);
      pass.setBindGroup(3, this._emptyGroup!.bindGroup!);
      pass.dispatchWorkgroups(
        Math.ceil(p.width / 4),
        Math.ceil(p.height / 4),
        Math.ceil(p.depth / 4)
      );

      pass.setPipeline(this._accumPipe.pipeline);
      pass.setBindGroup(0, this._sharedGroup!.bindGroup!);
      pass.setBindGroup(1, this._accumGroups![writeIdx]!.bindGroup!);
      pass.setBindGroup(2, this._emptyGroup!.bindGroup!);
      pass.setBindGroup(3, this._emptyGroup!.bindGroup!);
      pass.dispatchWorkgroups(Math.ceil(p.width / 8), Math.ceil(p.height / 8), 1);
    } finally {
      pass.end();
    }
    this._encoded = true;
  }

  invalidate(): void {
    this._uniforms.invalidate();
    this._history.invalidate();
  }

  settleFrame(accepted: boolean): void {
    const committed = accepted && this._captured && this._encoded;
    this._captured = false;
    this._encoded = false;
    this._uniforms.settleFrame(committed);
    this._history.settleFrame(committed);
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const b = this._backend;
    const releaseGroup = (g: BindGroupRecord | undefined): void => {
      if (g !== undefined) {
        b.bindGroups.release(g);
        if (b.bindGroups.getReferenceCount(g.key) === 0) {
          b.bindGroups.invalidate(g.key);
        }
      }
    };
    releaseGroup(this._sharedGroup);
    releaseGroup(this._emptyGroup);
    releaseGroup(this._injectGroups?.[0]);
    releaseGroup(this._injectGroups?.[1]);
    releaseGroup(this._accumGroups?.[0]);
    releaseGroup(this._accumGroups?.[1]);
    releaseGroup(this._sampleGroup);
    this._sharedGroup = undefined;
    this._emptyGroup = undefined;
    this._injectGroups = undefined;
    this._accumGroups = undefined;
    this._sampleGroup = undefined;
    if (this._injectPipe !== undefined) {
      b.pipelineCompiler.release(this._injectPipe);
      this._injectPipe = undefined;
    }
    if (this._accumPipe !== undefined) {
      b.pipelineCompiler.release(this._accumPipe);
      this._accumPipe = undefined;
    }
    if (this._injectModule !== undefined) {
      b.shaderCompiler.release(this._injectModule);
      this._injectModule = undefined;
    }
    if (this._accumModule !== undefined) {
      b.shaderCompiler.release(this._accumModule);
      this._accumModule = undefined;
    }
    if (!b.destroyed) {
      if (this._uniformBuf !== undefined) {
        b.releaseBufferResource(this._uniformBuf);
      }
      if (this._sampleUniformBuf !== undefined) {
        b.releaseBufferResource(this._sampleUniformBuf);
      }
      if (this._sampler !== undefined) {
        b.releaseSamplerResource(this._sampler);
      }
      if (this._repeatSampler !== undefined) {
        b.releaseSamplerResource(this._repeatSampler);
      }
    }
    this._uniformBuf = undefined;
    this._sampleUniformBuf = undefined;
    this._sampler = undefined;
    this._repeatSampler = undefined;
    this._history.destroy();
  }

  private async _prepare(signal: AbortSignal): Promise<void> {
    const b = this._backend;
    const CS = GPUShaderStage.COMPUTE;
    const CF = GPUShaderStage.COMPUTE | GPUShaderStage.FRAGMENT;
    signal.throwIfAborted();

    this._uniformBuf = b.createBufferResource({
      label: 'MapZeta froxel uniforms',
      size: VOLUMETRIC_FROXEL_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._sampleUniformBuf = b.createBufferResource({
      label: 'MapZeta froxel sample params',
      size: VOLUMETRIC_FROXEL_SAMPLE_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._sampler = b.createSamplerResource({
      label: 'MapZeta froxel clamp linear',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'clamp-to-edge',
      addressModeV: 'clamp-to-edge',
      addressModeW: 'clamp-to-edge',
    });
    this._repeatSampler = b.createSamplerResource({
      label: 'MapZeta froxel repeat linear',
      magFilter: 'linear',
      minFilter: 'linear',
      addressModeU: 'repeat',
      addressModeV: 'repeat',
      addressModeW: 'repeat',
    });

    const [sharedLayout, injectIoLayout, accumIoLayout, sampleLayout, emptyLayout] = await Promise.all([
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: CS, buffer: { type: 'uniform', minBindingSize: VOLUMETRIC_FROXEL_UNIFORM_BYTES } },
          { binding: 1, visibility: CS, sampler: { type: 'filtering' } },
          { binding: 2, visibility: CS, sampler: { type: 'filtering' } },
        ],
      }),
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: CS, texture: { sampleType: 'float', viewDimension: '2d' } },
          { binding: 1, visibility: CS, texture: { sampleType: 'float', viewDimension: '2d' } },
          { binding: 2, visibility: CS, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          { binding: 3, visibility: CS, texture: { sampleType: 'depth', viewDimension: '2d' } },
          { binding: 4, visibility: CS, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 5, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
          { binding: 6, visibility: CS, texture: { sampleType: 'float', viewDimension: '3d' } },
        ],
      }),
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: CS, texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } },
          { binding: 1, visibility: CS, storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' } },
        ],
      }),
      b.bindGroupLayouts.getOrCreate({
        entries: [
          { binding: 0, visibility: CF, buffer: { type: 'uniform', minBindingSize: VOLUMETRIC_FROXEL_SAMPLE_BYTES } },
          { binding: 1, visibility: CF, texture: { sampleType: 'float', viewDimension: '3d' } },
          { binding: 2, visibility: CF, sampler: { type: 'filtering' } },
          { binding: 3, visibility: CF, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        ],
      }),
      b.bindGroupLayouts.getOrCreate({ entries: [] }),
    ]);
    signal.throwIfAborted();
    this._sampleLayout = sampleLayout;

    const [injectSource, accumSource] = await Promise.all([
      createShaderSource({
        id: `mapzeta/volume/froxelInjectV2/${this.profile.quality}`,
        stage: 'compute',
        code: `${scatteringUtilsCode}\n${injectCode}`,
        entryPoints: ['volumetricFroxelInjectMain'],
      }),
      createShaderSource({
        id: 'mapzeta/volume/froxelAccumulateV2',
        stage: 'compute',
        code: accumulateCode,
        entryPoints: ['volumetricFroxelAccumulateMain'],
      }),
    ]);
    signal.throwIfAborted();

    const [injectMod, accumMod, injectPl, accumPl] = await Promise.all([
      b.shaderCompiler.acquireModule({ source: injectSource }),
      b.shaderCompiler.acquireModule({ source: accumSource }),
      b.pipelineLayouts.getOrCreate([sharedLayout, injectIoLayout, emptyLayout, emptyLayout]),
      b.pipelineLayouts.getOrCreate([sharedLayout, accumIoLayout, emptyLayout, emptyLayout]),
    ]);
    signal.throwIfAborted();
    this._injectModule = injectMod;
    this._accumModule = accumMod;

    const [injectPipe, accumPipe] = await Promise.all([
      b.pipelineCompiler.acquireCompute({
        layout: injectPl,
        compute: { module: injectMod, entryPoint: 'volumetricFroxelInjectMain' },
      }),
      b.pipelineCompiler.acquireCompute({
        layout: accumPl,
        compute: { module: accumMod, entryPoint: 'volumetricFroxelAccumulateMain' },
      }),
    ]);
    signal.throwIfAborted();
    this._injectPipe = injectPipe;
    this._accumPipe = accumPipe;

    const shadowView = this._cloudShadowView ?? this._history.blankShadowView;
    const transView = this._atmosphereView.transmittance.view;
    const multiScatView = this._atmosphereView.multipleScattering.view;

    const makeInjectGroup = (readIdx: 0 | 1): Promise<BindGroupRecord> => {
      const writeIdx: 0 | 1 = readIdx === 0 ? 1 : 0;
      return b.bindGroups.getOrCreate({
        layout: injectIoLayout,
        bindings: [
          { binding: 0, resource: b.resources.get(transView) },
          { binding: 1, resource: b.resources.get(multiScatView) },
          { binding: 2, resource: b.resources.get(shadowView) },
          { binding: 3, resource: b.resources.get(this._depth.view) },
          { binding: 4, resource: b.resources.get(this._history.frames[readIdx].scatterView) },
          { binding: 5, resource: b.resources.get(this._history.frames[writeIdx].scatterView) },
          { binding: 6, resource: b.resources.get(this._history.fogNoiseView) },
        ],
      });
    };

    const makeAccumGroup = (writeIdx: 0 | 1): Promise<BindGroupRecord> =>
      b.bindGroups.getOrCreate({
        layout: accumIoLayout,
        bindings: [
          { binding: 0, resource: b.resources.get(this._history.frames[writeIdx].scatterView) },
          { binding: 1, resource: b.resources.get(this._history.integratedView) },
        ],
      });

    const [sharedGroup, emptyGroup, inj0, inj1, acc0, acc1, sampleGroup] = await Promise.all([
      b.bindGroups.getOrCreate({
        layout: sharedLayout,
        bindings: [
          { binding: 0, resource: b.resources.get(this._uniformBuf) },
          { binding: 1, resource: b.resources.get(this._sampler) },
          { binding: 2, resource: b.resources.get(this._repeatSampler) },
        ],
      }),
      b.bindGroups.getOrCreate({ layout: emptyLayout, bindings: [] }),
      makeInjectGroup(0),
      makeInjectGroup(1),
      makeAccumGroup(0),
      makeAccumGroup(1),
      b.bindGroups.getOrCreate({
        layout: sampleLayout,
        bindings: [
          { binding: 0, resource: b.resources.get(this._sampleUniformBuf) },
          { binding: 1, resource: b.resources.get(this._history.integratedView) },
          { binding: 2, resource: b.resources.get(this._sampler) },
          { binding: 3, resource: b.resources.get(shadowView) },
        ],
      }),
    ]);
    signal.throwIfAborted();

    this._sharedGroup = sharedGroup;
    this._emptyGroup = emptyGroup;
    this._injectGroups = [inj0, inj1];
    this._accumGroups = [acc0, acc1];
    this._sampleGroup = sampleGroup;
  }
}

export { resolveVolumetricFroxelProfile };
