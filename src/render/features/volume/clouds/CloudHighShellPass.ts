/**
 * Internal-resolution stratified mid/high curved-shell cloud pass + depth-sorted layer merger.
 *
 * Runs strictly after `cloudTemporalResolve`, keeping pure low-cloud temporal history
 * uncontaminated and producing unified premultiplied multi-layer cloud radiance for
 * downstream `TemporalDisplayResolve` (TAA) and `CloudHdrCompositePass` (AA off) with
 * zero changes or VGPR expansion in display shaders.
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import {
  resolveCloudShaderTier,
  type CloudConfiguration,
  type CloudQualityProfile,
} from '../../../../shared/volume/Clouds.js';
import type {
  AtmosphereViewFrame,
  AtmosphereViewRenderer,
} from '../../environment/atmosphere/AtmosphereViewRenderer.js';
import { withAtmosphereViewGeometry } from '../../environment/atmosphere/AtmosphereShaderSource.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import scatteringUtilsCode from '../../../gpu/shaderLibrary/scatteringUtils.wgsl';
import depthCode from '../../../gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import volumetricFroxelSampleCode from '../../../gpu/shaderLibrary/volumetricFroxelSample.wgsl';
import type { VolumetricFroxelConsumerBindings } from '../froxel/VolumetricFroxelPass.js';
import { VOLUMETRIC_FROXEL_SAMPLE_BYTES } from '../froxel/VolumetricFroxelUniforms.js';
import type { CloudEnvironmentGeneration } from './CloudEnvironment.js';
import type { CloudScenePass } from './CloudScenePass.js';
import {
  CLOUD_HIGH_SHELL_UNIFORM_BYTES,
  CloudHighShellUniforms,
  type CloudHighShellPackSummary,
} from './CloudShellUniforms.js';
import cloudSceneCommonCode from './shaders/cloudSceneCommon.wgsl';
import cloudHighShellsDensityCode from './shaders/cloudHighShellsDensity.wgsl';
import cloudHighShellsLightingCode from './shaders/cloudHighShellsLighting.wgsl';
import cloudSolarDiscDiffusionCode from './shaders/cloudSolarDiscDiffusion.wgsl';
import cloudHighShellsMergeCode from './shaders/cloudHighShells.wgsl';

export interface CloudHighShellFrameTargets {
  readonly lowColorTexture: GPUTexture;
  readonly lowColorView: GPUTextureView;
  readonly lowDistView: GPUTextureView;
  readonly lowCompleteTexture: GPUTexture;
  readonly lowCompleteView: GPUTextureView;
  readonly composedColorTexture: GPUTexture;
  readonly composedColorView: GPUTextureView;
  readonly composedCompleteTexture: GPUTexture;
  readonly composedCompleteView: GPUTextureView;
}

export interface CloudHighShellPassOptions {
  readonly backend: WebGPUBackend;
  readonly generation: CloudEnvironmentGeneration;
  readonly scenePass: CloudScenePass;
  readonly atmosphereView: AtmosphereViewRenderer;
  readonly resolved: ResolvedAtmosphere;
  readonly depth: SceneDepthSnapshot;
  readonly profile: CloudQualityProfile;
  readonly frameTargets: readonly [CloudHighShellFrameTargets, CloudHighShellFrameTargets];
  readonly volumetricFroxel?: VolumetricFroxelConsumerBindings | undefined;
  readonly signal: AbortSignal;
}

export class CloudHighShellPass {
  private readonly _backend: WebGPUBackend;
  private readonly _generation: CloudEnvironmentGeneration;
  private readonly _scenePass: CloudScenePass;
  private readonly _atmosphereView: AtmosphereViewRenderer;
  private readonly _resolved: ResolvedAtmosphere;
  private readonly _depth: SceneDepthSnapshot;
  private readonly _profile: CloudQualityProfile;
  private readonly _frameTargets: readonly [CloudHighShellFrameTargets, CloudHighShellFrameTargets];
  private readonly _volumetricFroxel: VolumetricFroxelConsumerBindings | undefined;
  private readonly _hasHorizon: boolean;
  private readonly _uniforms = new CloudHighShellUniforms();
  private readonly _shaderTier: 0 | 1 | 2 | 3;

  private _uniformBuf: GPUBuffer | undefined;
  private _module: ShaderModuleHandle | undefined;
  private _pipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private _materialGroup: BindGroupRecord | undefined;
  private _atmoGroups: readonly BindGroupRecord[] | undefined;
  private _ioGroups: readonly [BindGroupRecord, BindGroupRecord] | undefined;

  private _currentAtmoFrame: AtmosphereViewFrame | undefined;
  private _activeThisFrame = false;
  private _destroyed = false;

  private constructor(options: CloudHighShellPassOptions) {
    this._backend = options.backend;
    this._generation = options.generation;
    this._scenePass = options.scenePass;
    this._atmosphereView = options.atmosphereView;
    this._resolved = options.resolved;
    this._depth = options.depth;
    this._profile = options.profile;
    this._frameTargets = options.frameTargets;
    this._volumetricFroxel = options.volumetricFroxel;
    this._hasHorizon = options.atmosphereView.outputs[0]?.horizon !== undefined;
    this._shaderTier = resolveCloudShaderTier(options.profile.quality);
  }

  static async create(options: CloudHighShellPassOptions): Promise<CloudHighShellPass> {
    const pass = new CloudHighShellPass(options);
    try {
      await pass._prepare(options.signal);
      return pass;
    } catch (error) {
      pass.destroy();
      throw error;
    }
  }

  get hasActiveShellWork(): boolean {
    return (
      this._activeThisFrame ||
      this._volumetricFroxel !== undefined ||
      this._profile.shellWidth !== this._profile.internalWidth ||
      this._profile.shellHeight !== this._profile.internalHeight
    );
  }

  /** Borrow the packed 720-byte Float32 uniform array (read-only snapshot for CloudShadowMapPass). */
  get uniformsData(): Float32Array {
    return this._uniforms.data;
  }

  /**
   * Synchronize mid/high cloud atlas residency, pack 704-byte Float64-derived shell uniforms,
   * and return active shell altitude bounds for silhouette occlusion.
   */
  captureFrame(
    displayView: FrameView,
    atmoFrame: AtmosphereViewFrame,
    configuration: CloudConfiguration,
    simTimeSec: number
  ): CloudHighShellPackSummary {
    this._currentAtmoFrame = atmoFrame;
    const slots = this._generation.syncShellAtlases(configuration);
    const coords = this._scenePass.coordinates;
    const summary = this._uniforms.capture({
      displayView,
      resolved: this._resolved,
      configuration,
      up: coords.localUp,
      east: coords.localEast,
      north: coords.localNorth,
      altitudeMetres: coords.altitudeMetres,
      simTimeSec,
      shaderTier: this._shaderTier,
      outputWidth: this._profile.outputWidth,
      internalWidth: this._profile.internalWidth,
      shellWidth: this._profile.shellWidth,
      shellHeight: this._profile.shellHeight,
      midReadySlot: slots.midReadySlot,
      highReadySlot: slots.highReadySlot,
    });
    this._activeThisFrame = summary.anyActive;
    const needsShellPass =
      this._activeThisFrame ||
      this._volumetricFroxel !== undefined ||
      this._profile.shellWidth !== this._profile.internalWidth ||
      this._profile.shellHeight !== this._profile.internalHeight;
    if (needsShellPass && this._uniformBuf !== undefined) {
      this._backend.device.queue.writeBuffer(this._uniformBuf, 0, this._uniforms.data);
    }
    return summary;
  }

  /**
   * Encode either the full mid/high shell + layer-merge compute pass (when active & ready),
   * a fast decoupled low-cloud resample / Froxel application to `shellWidth x shellHeight`,
   * or a zero-shader GPU copy when shell and low internal dimensions match and shells+Froxel are disabled.
   */
  encode(
    encoder: GPUCommandEncoder,
    writeIndex: 0 | 1,
    timestampWrites?: GPUComputePassTimestampWrites
  ): void {
    if (this._destroyed) {
      return;
    }
    const targets = this._frameTargets[writeIndex];
    const atmoFrame = this._currentAtmoFrame;
    const sameDims =
      this._profile.shellWidth === this._profile.internalWidth &&
      this._profile.shellHeight === this._profile.internalHeight;
    const runShader = this._activeThisFrame || this._volumetricFroxel !== undefined || !sameDims;
    if (!runShader || atmoFrame === undefined || this._pipeline?.pipeline === undefined) {
      if (sameDims) {
        encoder.copyTextureToTexture(
          { texture: targets.lowColorTexture },
          { texture: targets.composedColorTexture },
          [this._profile.internalWidth, this._profile.internalHeight, 1]
        );
        encoder.copyTextureToTexture(
          { texture: targets.lowCompleteTexture },
          { texture: targets.composedCompleteTexture },
          [this._profile.internalWidth, this._profile.internalHeight, 1]
        );
      }
      return;
    }
    const atmoGroup = this._atmoGroups?.[atmoFrame.output.index] ?? this._atmoGroups?.[0];
    if (atmoGroup?.bindGroup === undefined) {
      return;
    }
    const pass = encoder.beginComputePass({
      label: this._activeThisFrame
        ? 'MapZeta cloud high shells + merge'
        : this._volumetricFroxel !== undefined
          ? 'MapZeta cloud low resample + froxel'
          : 'MapZeta cloud low resample',
      ...(this.hasActiveShellWork && timestampWrites !== undefined ? { timestampWrites } : {}),
    });
    try {
      pass.setPipeline(this._pipeline.pipeline);
      pass.setBindGroup(0, this._scenePass.sharedGroup);
      pass.setBindGroup(1, this._materialGroup!.bindGroup!);
      pass.setBindGroup(2, atmoGroup.bindGroup, [atmoFrame.uniform.offset]);
      pass.setBindGroup(3, this._ioGroups![writeIndex]!.bindGroup!);
      pass.dispatchWorkgroups(
        Math.ceil(this._profile.shellWidth / 8),
        Math.ceil(this._profile.shellHeight / 8),
        1
      );
    } finally {
      pass.end();
    }
  }

  settleFrame(): void {
    this._currentAtmoFrame = undefined;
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
    releaseGroup(this._materialGroup);
    if (this._atmoGroups !== undefined) {
      for (let i = 0; i < this._atmoGroups.length; i++) {
        releaseGroup(this._atmoGroups[i]);
      }
    }
    releaseGroup(this._ioGroups?.[0]);
    releaseGroup(this._ioGroups?.[1]);
    this._materialGroup = undefined;
    this._atmoGroups = undefined;
    this._ioGroups = undefined;
    if (this._pipeline !== undefined) {
      b.pipelineCompiler.release(this._pipeline);
      this._pipeline = undefined;
    }
    if (this._module !== undefined) {
      b.shaderCompiler.release(this._module);
      this._module = undefined;
    }
    if (this._uniformBuf !== undefined && !b.destroyed) {
      b.releaseBufferResource(this._uniformBuf);
    }
    this._uniformBuf = undefined;
  }

  private _buildShaderCode(): string {
    const outFormat = this._profile.colorFormat;
    const hasFroxel = this._volumetricFroxel !== undefined;
    const froxelBindings = hasFroxel
      ? [
          '@group(3) @binding(5) var<uniform> vfSampleParams: VolumetricFroxelSampleParams;',
          '@group(3) @binding(6) var vfIntegratedTex: texture_3d<f32>;',
          '@group(3) @binding(7) var vfLinearSampler: sampler;',
        ].join('\n')
      : '';
    const froxelFn = hasFroxel
      ? `fn chApplyFroxel(c: vec4f, distM: f32, uv: vec2f) -> vec4f {
  if (c.a <= 0.00001 || distM <= 0.1) {
    return c;
  }
  let vf = mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, uv, distM);
  let froxToCloud = vfSampleParams.scaleCtrl.y / max(1e-6, lc.mieExtinction.w);
  let rad = max(vec3f(0.0), c.rgb * vf.a + c.a * (vf.rgb * froxToCloud));
  return vec4f(clamp(rad, vec3f(0.0), vec3f(60000.0)), c.a);
}`
      : `fn chApplyFroxel(c: vec4f, distM: f32, uv: vec2f) -> vec4f {
  return c;
}`;
    const combinedTemplate =
      cloudHighShellsDensityCode +
      '\n' +
      cloudHighShellsLightingCode +
      '\n' +
      cloudSolarDiscDiffusionCode +
      '\n' +
      cloudHighShellsMergeCode;
    const template = combinedTemplate
      .replace(
        '/* CLOUD_HORIZON_TEXTURE */',
        this._hasHorizon ? '@group(2) @binding(4) var horizonTexture: texture_3d<f32>;' : ''
      )
      .replace('/* CLOUD_HORIZON_SAMPLING */', this._hasHorizon ? '/* ATM_HORIZON_SAMPLING */' : '')
      .replace(
        '/* CLOUD_AERIAL_RESOLVE */',
        this._hasHorizon ? '/* ATM_AERIAL_RESOLVE_HORIZON */' : '/* ATM_AERIAL_RESOLVE */'
      )
      .replace('/* CH_OUT_FORMAT */', outFormat)
      .replace('/* CH_FROXEL_BINDINGS */', froxelBindings)
      .replace('/* CH_FROXEL_APPLY_FN */', froxelFn);
    return (
      scatteringUtilsCode +
      '\n' +
      depthCode +
      '\n' +
      (hasFroxel ? volumetricFroxelSampleCode + '\n' : '') +
      cloudSceneCommonCode +
      '\n' +
      withAtmosphereViewGeometry(template)
    );
  }

  private async _prepare(signal: AbortSignal): Promise<void> {
    const b = this._backend;
    const res = this._generation.resources;
    signal.throwIfAborted();

    this._uniformBuf = b.createBufferResource({
      label: 'MapZeta cloud high shell uniforms',
      size: CLOUD_HIGH_SHELL_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    const CS = GPUShaderStage.COMPUTE;
    const tex2d = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CS,
      texture: { sampleType: 'float', viewDimension: '2d' },
    });
    const texUnf = (binding: number): GPUBindGroupLayoutEntry => ({
      binding,
      visibility: CS,
      texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
    });

    const atmoEntries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: CS,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 512 },
      },
      { binding: 1, visibility: CS, texture: { sampleType: 'float', viewDimension: '3d' } },
      { binding: 2, visibility: CS, sampler: { type: 'filtering' } },
      { binding: 3, visibility: CS, texture: { sampleType: 'depth', viewDimension: '2d' } },
      { binding: 5, visibility: CS, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
    ];
    if (this._hasHorizon) {
      atmoEntries.push({ binding: 4, visibility: CS, texture: { sampleType: 'float', viewDimension: '3d' } });
    }

    const hasFroxel = this._volumetricFroxel !== undefined;
    const ioEntries: GPUBindGroupLayoutEntry[] = [
      texUnf(0),
      texUnf(1),
      {
        binding: 2,
        visibility: CS,
        storageTexture: { access: 'write-only', format: this._profile.colorFormat, viewDimension: '2d' },
      },
      texUnf(3),
      {
        binding: 4,
        visibility: CS,
        storageTexture: {
          access: 'write-only',
          format: this._profile.completeFormat,
          viewDimension: '2d',
        },
      },
    ];
    if (hasFroxel) {
      ioEntries.push(
        {
          binding: 5,
          visibility: CS,
          buffer: { type: 'uniform', minBindingSize: VOLUMETRIC_FROXEL_SAMPLE_BYTES },
        },
        { binding: 6, visibility: CS, texture: { sampleType: 'float', viewDimension: '3d' } },
        { binding: 7, visibility: CS, sampler: { type: 'filtering' } }
      );
    }

    const [materialLayout, atmoLayout, ioLayout]: readonly [
      BindGroupLayoutRecord,
      BindGroupLayoutRecord,
      BindGroupLayoutRecord,
    ] = await Promise.all([
      b.bindGroupLayouts.getOrCreate({
        entries: [
          tex2d(0),
          tex2d(1),
          { binding: 2, visibility: CS, texture: { sampleType: 'float', viewDimension: '2d-array' } },
          {
            binding: 3,
            visibility: CS,
            buffer: { type: 'uniform', minBindingSize: CLOUD_HIGH_SHELL_UNIFORM_BYTES },
          },
          { binding: 4, visibility: CS, texture: { sampleType: 'float', viewDimension: '3d' } },
          tex2d(5),
          tex2d(7),
        ],
      }),
      b.bindGroupLayouts.getOrCreate({ entries: atmoEntries }),
      b.bindGroupLayouts.getOrCreate({ entries: ioEntries }),
    ]);
    signal.throwIfAborted();

    const source = await createShaderSource({
      id: `mapzeta/clouds/highShells/${this._hasHorizon ? 'horizon' : 'standard'}/${this._profile.colorFormat}${hasFroxel ? '/froxel' : ''}`,
      stage: 'compute',
      code: this._buildShaderCode(),
      entryPoints: ['cloudHighShellsMain'],
    });
    this._module = await b.shaderCompiler.acquireModule({ source });
    signal.throwIfAborted();

    const pipelineLayout = await b.pipelineLayouts.getOrCreate([
      this._scenePass.sharedLayout,
      materialLayout,
      atmoLayout,
      ioLayout,
    ]);
    this._pipeline = await b.pipelineCompiler.acquireCompute({
      layout: pipelineLayout,
      compute: { module: this._module, entryPoint: 'cloudHighShellsMain' },
    });
    signal.throwIfAborted();

    const outputs = this._atmosphereView.outputs;
    const atmoSlot = this._atmosphereView.samplingUniformSlot;

    const makeAtmoGroup = (output: (typeof outputs)[number]): Promise<BindGroupRecord> =>
      b.bindGroups.getOrCreate({
        layout: atmoLayout,
        bindings: [
          { binding: 0, resource: b.resources.get(atmoSlot.buffer), staticOffset: 0, staticSize: 512 },
          { binding: 1, resource: b.resources.get(output.aerial.view) },
          { binding: 2, resource: b.resources.get(output.sampler) },
          { binding: 3, resource: b.resources.get(this._depth.view) },
          ...(this._hasHorizon ? [{ binding: 4, resource: b.resources.get(output.horizon!.view) }] : []),
          { binding: 5, resource: b.resources.get(output.sky.view) },
        ],
      });

    const makeIoGroup = (t: CloudHighShellFrameTargets): Promise<BindGroupRecord> => {
      const bindings = [
        { binding: 0, resource: b.resources.get(t.lowColorView) },
        { binding: 1, resource: b.resources.get(t.lowDistView) },
        { binding: 2, resource: b.resources.get(t.composedColorView) },
        { binding: 3, resource: b.resources.get(t.lowCompleteView) },
        { binding: 4, resource: b.resources.get(t.composedCompleteView) },
      ];
      if (this._volumetricFroxel !== undefined) {
        bindings.push(
          { binding: 5, resource: b.resources.get(this._volumetricFroxel.sampleUniformBuffer) },
          { binding: 6, resource: b.resources.get(this._volumetricFroxel.integratedView) },
          { binding: 7, resource: b.resources.get(this._volumetricFroxel.sampler) }
        );
      }
      return b.bindGroups.getOrCreate({ layout: ioLayout, bindings });
    };

    const [matGroup, atmoGroups, io0, io1] = await Promise.all([
      b.bindGroups.getOrCreate({
        layout: materialLayout,
        bindings: [
          { binding: 0, resource: b.resources.get(this._generation.transmittanceView) },
          { binding: 1, resource: b.resources.get(this._generation.skyIrradianceView) },
          { binding: 2, resource: b.resources.get(res.shellAtlasArrayView) },
          { binding: 3, resource: b.resources.get(this._uniformBuf) },
          { binding: 4, resource: b.resources.get(res.noiseView) },
          { binding: 5, resource: b.resources.get(res.weatherMapView) },
          { binding: 7, resource: b.resources.get(res.curlView) },
        ],
      }),
      Promise.all(outputs.map((output) => makeAtmoGroup(output))),
      makeIoGroup(this._frameTargets[0]),
      makeIoGroup(this._frameTargets[1]),
    ]);
    signal.throwIfAborted();
    this._materialGroup = matGroup;
    this._atmoGroups = atmoGroups;
    this._ioGroups = [io0, io1];
  }
}
