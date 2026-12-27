/**
 * Volumetric cloud plugin for MapZeta's TemporalLayerPlugin architecture.
 *
 * Encodes full-resolution volumetric clouds (CloudFieldCache + CloudSceneMarch) and an
 * independent depth-gated 1x1 temporal resolve over unexposed SCENE_COLOR_SCALE radiance.
 * Works identically under both scene TAA on (display-only MRT fusion via cloudDisplayComposition)
 * and scene AA off (linear HDR composite via CloudHdrCompositePass).
 */

import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import {
  resolveCloudQualityProfile,
  resolveCloudShaderTier,
  type CloudConfiguration,
  type CloudQuality,
} from '../../../../shared/volume/Clouds.js';
import type { AtmosphereViewRenderer } from '../../environment/atmosphere/AtmosphereViewRenderer.js';
import type { CloudEnvironmentGeneration } from '../../volume/clouds/CloudEnvironment.js';
import {
  CloudHighShellPass,
  type CloudHighShellFrameTargets,
} from '../../volume/clouds/CloudHighShellPass.js';
import { CloudScenePass } from '../../volume/clouds/CloudScenePass.js';
import { CloudShadowMapPass, type CloudShadowSnapshot } from '../../volume/clouds/CloudShadowMapPass.js';
import type { VolumetricFroxelConsumerBindings } from '../../volume/froxel/VolumetricFroxelPass.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import { PostProcessStageContract } from '../../postProcess/PostProcessStageContract.js';
import type { PostProcessResource } from '../../postProcess/PostProcessTypes.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import scatteringUtilsCode from '../../../gpu/shaderLibrary/scatteringUtils.wgsl';
import fullscreenUvVertexCode from '../../../gpu/shaderLibrary/fullscreenTriangleUvVertex.wgsl';
import cloudSceneCommonCode from '../../volume/clouds/shaders/cloudSceneCommon.wgsl';
import cloudTemporalResolveCode from './shaders/cloudTemporalResolve.wgsl';
import { CloudTemporalHistory } from './CloudTemporalHistory.js';
import type { CloudDiagnosticCounterSample } from '../../../../shared/volume/CloudDiagnostics.js';
import type { CloudPassTimestampWrites } from '../../volume/clouds/CloudGpuTelemetry.js';
import type {
  PreparedTemporalLayer,
  TemporalLayerDisplayInput,
  TemporalLayerFrameInputs,
  TemporalLayerGraphDeclaration,
  TemporalLayerPlugin,
  TemporalLayerPrepareInputs,
} from '../TemporalLayerPlugin.js';

export interface CloudTemporalPluginOptions {
  readonly generation: CloudEnvironmentGeneration;
  readonly atmosphereView: AtmosphereViewRenderer;
  readonly resolved: ResolvedAtmosphere;
  readonly getConfiguration: () => CloudConfiguration;
  readonly getSimTimeSec: () => number;
  readonly quality?: CloudQuality | undefined;
  readonly cloudShadow?:
    { readonly size: number; readonly nearSpanMetres: number; readonly farSpanMetres: number } | undefined;
}

const SCENE_RADIANCE_DIVISOR = 65536.0;

class PreparedCloudTemporalLayer implements PreparedTemporalLayer {
  readonly displayInput: TemporalLayerDisplayInput;

  private readonly _backend: WebGPUBackend;
  private readonly _generation: CloudEnvironmentGeneration;
  private readonly _atmosphereView: AtmosphereViewRenderer;
  private readonly _resolved: ResolvedAtmosphere;
  private readonly _depth: SceneDepthSnapshot;
  private readonly _scenePass: CloudScenePass;
  private _highShellPass: CloudHighShellPass | undefined;
  private readonly _shadowPass: CloudShadowMapPass | undefined;
  private readonly _history: CloudTemporalHistory;
  private readonly _getConfiguration: () => CloudConfiguration;
  private readonly _getSimTimeSec: () => number;
  private readonly _composition = new Float64Array([1, 0, 0, 1]);
  private _exposureMultiplier = 1;
  private _displayGain = 1;
  private readonly _vertModule: ShaderModuleHandle;
  private readonly _fragModule: ShaderModuleHandle;
  private readonly _resolvePipe: PipelineHandle<GPURenderPipeline>;
  private readonly _emptyGroup: BindGroupRecord;
  private readonly _resolveGroups: readonly [BindGroupRecord, BindGroupRecord];

  private _frameCaptured = false;
  private _frameEncoded = false;
  private _destroyed = false;

  constructor(params: {
    readonly backend: WebGPUBackend;
    readonly generation: CloudEnvironmentGeneration;
    readonly atmosphereView: AtmosphereViewRenderer;
    readonly resolved: ResolvedAtmosphere;
    readonly depth: SceneDepthSnapshot;
    readonly scenePass: CloudScenePass;
    readonly highShellPass: CloudHighShellPass | undefined;
    readonly shadowPass: CloudShadowMapPass | undefined;
    readonly history: CloudTemporalHistory;
    readonly getConfiguration: () => CloudConfiguration;
    readonly getSimTimeSec: () => number;
    readonly vertModule: ShaderModuleHandle;
    readonly fragModule: ShaderModuleHandle;
    readonly resolvePipe: PipelineHandle<GPURenderPipeline>;
    readonly emptyGroup: BindGroupRecord;
    readonly resolveGroups: readonly [BindGroupRecord, BindGroupRecord];
  }) {
    this._backend = params.backend;
    this._generation = params.generation;
    this._atmosphereView = params.atmosphereView;
    this._resolved = params.resolved;
    this._depth = params.depth;
    this._scenePass = params.scenePass;
    this._highShellPass = params.highShellPass;
    this._shadowPass = params.shadowPass;
    this._history = params.history;
    this._getConfiguration = params.getConfiguration;
    this._getSimTimeSec = params.getSimTimeSec;
    this._vertModule = params.vertModule;
    this._fragModule = params.fragModule;
    this._resolvePipe = params.resolvePipe;
    this._emptyGroup = params.emptyGroup;
    this._resolveGroups = params.resolveGroups;
    this.displayInput = Object.freeze({
      colors: Object.freeze([
        params.history.frames[0].composedColorView,
        params.history.frames[1].composedColorView,
      ] as const),
      complete: Object.freeze([
        params.history.frames[0].composedCompleteView,
        params.history.frames[1].composedCompleteView,
      ] as const),
      silhouetteOverride: params.history.overrideView,
      composition: this._composition,
    });
    this._composition[2] = params.history.profile.decoupledResolution ? 1 : 0;
  }

  setExposure(exposureMultiplier: number, displayGain = 1): void {
    this._exposureMultiplier = exposureMultiplier;
    this._displayGain = displayGain;
    this._composition[0] =
      exposureMultiplier * (this._scenePass.coordinates.storageDivisor / SCENE_RADIANCE_DIVISOR);
    this._composition[3] = displayGain;
  }

  get internalWidth(): number {
    return this._history.width;
  }

  get internalHeight(): number {
    return this._history.height;
  }

  get hasHorizon(): boolean {
    return this._scenePass.hasHorizon;
  }

  get hasFieldWork(): boolean {
    return this._scenePass.hasFieldWork;
  }

  get fieldEncodedThisFrame(): boolean {
    return this._scenePass.fieldEncodedThisFrame;
  }

  get hasHighShellWork(): boolean {
    return this._highShellPass?.hasActiveShellWork ?? false;
  }

  get hasShadowWork(): boolean {
    return this._shadowPass?.hasWork ?? false;
  }

  get cloudShadowView(): GPUTextureView | undefined {
    return this._shadowPass?.view;
  }

  get cloudShadowSnapshot(): CloudShadowSnapshot | undefined {
    return this._shadowPass?.snapshot;
  }

  get highShellUniformsData(): Float32Array | undefined {
    return this._highShellPass?.uniformsData;
  }

  async attachVolumetricFroxel(froxel: VolumetricFroxelConsumerBindings, signal: AbortSignal): Promise<void> {
    if (this._destroyed) {
      return;
    }
    const previous = this._highShellPass;
    const [next] = await Promise.all([
      CloudHighShellPass.create({
        backend: this._backend,
        generation: this._generation,
        scenePass: this._scenePass,
        atmosphereView: this._atmosphereView,
        resolved: this._resolved,
        depth: this._depth,
        profile: this._history.profile,
        frameTargets: makeHighShellFrameTargets(this._history),
        volumetricFroxel: froxel,
        signal,
      }),
      this._scenePass.attachVolumetricFroxel(froxel, signal),
    ]);
    if (this._destroyed) {
      next.destroy();
      return;
    }
    this._highShellPass = next;
    previous?.destroy();
  }

  encodeShadowMap(
    encoder: GPUCommandEncoder,
    timestampWrites?: GPUComputePassTimestampWrites,
    fieldTimestampWrites?: GPUComputePassTimestampWrites
  ): void {
    if (this._destroyed || !this._frameCaptured || this._shadowPass === undefined) {
      return;
    }
    this._shadowPass.encode(encoder, timestampWrites, fieldTimestampWrites);
  }

  getDiagnosticCounters(): CloudDiagnosticCounterSample | undefined {
    return this._scenePass.getDiagnosticCounters();
  }

  requestDiagnosticSample(): Promise<CloudDiagnosticCounterSample | undefined> {
    return this._scenePass.requestDiagnosticSample();
  }

  beginFrame(inputs: TemporalLayerFrameInputs): void {
    this._frameCaptured = false;
    this._frameEncoded = false;
    if (this._destroyed || inputs.atmosphereFrame === undefined || inputs.light === undefined) {
      return;
    }
    if (!this._history.valid) {
      this._scenePass.invalidate('history-invalid');
    }
    const config = this._getConfiguration();
    const simTimeSec = this._getSimTimeSec();
    this._scenePass.captureFrame(
      inputs.displayView,
      inputs.rasterView,
      inputs.atmosphereFrame,
      inputs.light,
      config,
      this._history.width,
      this._history.height,
      simTimeSec,
      inputs.jitterUv
    );
    if (this._highShellPass !== undefined) {
      const highSummary = this._highShellPass.captureFrame(
        inputs.displayView,
        inputs.atmosphereFrame,
        config,
        simTimeSec
      );
      this._scenePass.updateHighShellBounds(
        highSummary.minShellBotMetres,
        highSummary.maxShellTopMetres,
        highSummary.anyActive,
        config.lowLayerEnabled
      );
    }
    this._shadowPass?.captureFrame(config);
    // Downstream display / HDR composite reads the exact history slot & dynamic storage scale written this frame.
    this._composition[0] =
      this._exposureMultiplier * (this._scenePass.coordinates.storageDivisor / SCENE_RADIANCE_DIVISOR);
    this._composition[1] = this._history.writeIndex;
    this._composition[2] = this._history.profile.decoupledResolution ? 1 : 0;
    this._composition[3] = this._displayGain;
    this._frameCaptured = true;
  }

  encode(encoder: GPUCommandEncoder, timestamps?: CloudPassTimestampWrites): void {
    if (this._destroyed || !this._frameCaptured) {
      return;
    }
    this._scenePass.encodeMarch(encoder, this._history.marchTargets, this._history.readIndex, timestamps);
    if (this._history.profile.decoupledResolution) {
      this._scenePass.encodeSilhouetteOverride(encoder, this._history.overrideView, timestamps?.override);
    }

    const out = this._history.writeFrame;
    const resolveGroup = this._resolveGroups[this._history.readIndex];
    const resolvePass = encoder.beginRenderPass({
      label: 'MapZeta cloud temporal resolve',
      colorAttachments: [
        { view: out.colorView, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] },
        { view: out.distView, loadOp: 'clear', storeOp: 'store', clearValue: [-1, 0, 0, 0] },
        { view: out.completeView, loadOp: 'clear', storeOp: 'store', clearValue: [1, 0, 0, 1] },
      ],
      ...(timestamps?.resolve !== undefined ? { timestampWrites: timestamps.resolve } : {}),
    });
    try {
      resolvePass.setPipeline(this._resolvePipe.pipeline!);
      resolvePass.setBindGroup(0, this._scenePass.sharedGroup);
      resolvePass.setBindGroup(1, this._emptyGroup.bindGroup!);
      resolvePass.setBindGroup(2, resolveGroup.bindGroup!);
      resolvePass.draw(3);
    } finally {
      resolvePass.end();
    }
    this._highShellPass?.encode(encoder, this._history.writeIndex, timestamps?.highShell);
    this._frameEncoded = true;
  }

  invalidate(reason: string): void {
    this._scenePass.invalidate(reason);
    // Keep world-space `CloudShadowMapPass` and reprojectable `CloudTemporalHistory` intact across
    // `'camera-cut'` (`camera.setView`); `CloudFrameCoordinates` and `CloudShadowMapPass` evaluate
    // actual camera displacement / angular snap thresholds per frame.
    if (reason !== 'camera-cut') {
      this._shadowPass?.invalidate();
      this._history.invalidate();
    }
  }

  settleFrame(accepted: boolean): void {
    const committed = accepted && this._frameCaptured && this._frameEncoded;
    this._frameCaptured = false;
    this._frameEncoded = false;
    this._scenePass.settleFrame(committed);
    this._shadowPass?.settleFrame(committed);
    this._highShellPass?.settleFrame();
    this._history.settleFrame(committed);
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    const b = this._backend;
    for (const g of [this._emptyGroup, this._resolveGroups[0], this._resolveGroups[1]]) {
      b.bindGroups.release(g);
      if (b.bindGroups.getReferenceCount(g.key) === 0) {
        b.bindGroups.invalidate(g.key);
      }
    }
    b.pipelineCompiler.release(this._resolvePipe);
    b.shaderCompiler.release(this._vertModule);
    b.shaderCompiler.release(this._fragModule);
    this._shadowPass?.destroy();
    this._highShellPass?.destroy();
    this._highShellPass = undefined;
    this._scenePass.destroy();
    this._history.destroy();
  }
}

function makeHighShellFrameTargets(
  history: CloudTemporalHistory
): readonly [CloudHighShellFrameTargets, CloudHighShellFrameTargets] {
  return [
    {
      lowColorTexture: history.frames[0].colorTexture,
      lowColorView: history.frames[0].colorView,
      lowDistView: history.frames[0].distView,
      lowCompleteTexture: history.frames[0].completeTexture,
      lowCompleteView: history.frames[0].completeView,
      composedColorTexture: history.frames[0].composedColorTexture,
      composedColorView: history.frames[0].composedColorView,
      composedCompleteTexture: history.frames[0].composedCompleteTexture,
      composedCompleteView: history.frames[0].composedCompleteView,
    },
    {
      lowColorTexture: history.frames[1].colorTexture,
      lowColorView: history.frames[1].colorView,
      lowDistView: history.frames[1].distView,
      lowCompleteTexture: history.frames[1].completeTexture,
      lowCompleteView: history.frames[1].completeView,
      composedColorTexture: history.frames[1].composedColorTexture,
      composedColorView: history.frames[1].composedColorView,
      composedCompleteTexture: history.frames[1].composedCompleteTexture,
      composedCompleteView: history.frames[1].composedCompleteView,
    },
  ];
}

export class CloudTemporalPlugin implements TemporalLayerPlugin {
  readonly id = 'volumetric-clouds';

  constructor(private readonly _options: CloudTemporalPluginOptions) {}

  declareGraph(extent: {
    readonly width: number;
    readonly height: number;
    readonly coverageFormat: GPUTextureFormat;
  }): TemporalLayerGraphDeclaration {
    const { width, height, coverageFormat } = extent;
    const quality = this._options.quality ?? this._options.getConfiguration().quality;
    const profile = resolveCloudQualityProfile(quality, width, height);
    const outDesc = (format: GPUTextureFormat) =>
      Object.freeze({
        domain: 'scene-linear' as const,
        resolution: 'internal' as const,
        width,
        height,
        format,
      });
    const internalDesc = (format: GPUTextureFormat) =>
      Object.freeze({
        domain: 'scene-linear' as const,
        resolution: 'internal' as const,
        width: profile.internalWidth,
        height: profile.internalHeight,
        format,
      });
    const resourceList: PostProcessResource[] = [
      {
        id: 'cloudCoverage',
        resourceType: 'texture',
        lifetime: 'imported',
        descriptor: outDesc(coverageFormat),
      },
      {
        id: 'cloudDepth',
        resourceType: 'texture',
        lifetime: 'imported',
        descriptor: outDesc('depth32float'),
      },
      {
        id: 'cloudPreviousColor',
        resourceType: 'texture',
        lifetime: 'history',
        descriptor: internalDesc(profile.colorFormat),
      },
      {
        id: 'cloudPreviousDist',
        resourceType: 'texture',
        lifetime: 'history',
        descriptor: internalDesc('r32float'),
      },
      {
        id: 'cloudPreviousComplete',
        resourceType: 'texture',
        lifetime: 'history',
        descriptor: internalDesc(profile.completeFormat),
      },
      {
        id: 'cloudCurrentColor',
        resourceType: 'texture',
        lifetime: 'history',
        descriptor: internalDesc(profile.colorFormat),
      },
      {
        id: 'cloudCurrentDist',
        resourceType: 'texture',
        lifetime: 'history',
        descriptor: internalDesc('r32float'),
      },
      {
        id: 'cloudCurrentComplete',
        resourceType: 'texture',
        lifetime: 'history',
        descriptor: internalDesc(profile.completeFormat),
      },
    ];
    const writes = ['cloudCurrentColor', 'cloudCurrentDist', 'cloudCurrentComplete'];
    const displayReads = ['cloudCurrentColor', 'cloudCurrentComplete'];
    if (profile.decoupledResolution) {
      resourceList.push({
        id: 'cloudSilhouetteOverride',
        resourceType: 'texture',
        lifetime: 'history',
        descriptor: outDesc('rgba16float'),
      });
      writes.push('cloudSilhouetteOverride');
      displayReads.push('cloudSilhouetteOverride');
    }
    const resources: readonly PostProcessResource[] = Object.freeze(resourceList);
    const stageContract = new PostProcessStageContract({
      name: 'Volumetric cloud march and temporal resolve',
      phase: 'hdr-before-temporal',
      colorInput: 'cloudPreviousColor',
      colorOutput: 'cloudCurrentColor',
      inputDomain: 'scene-linear',
      outputDomain: 'scene-linear',
      inputResolution: 'internal',
      outputResolution: 'internal',
      history: true,
      reads: [
        'cloudCoverage',
        'cloudDepth',
        'cloudPreviousColor',
        'cloudPreviousDist',
        'cloudPreviousComplete',
      ],
      writes,
    });
    return Object.freeze({
      resources,
      stageContract,
      displayReads: Object.freeze(displayReads),
    });
  }

  async prepare(inputs: TemporalLayerPrepareInputs): Promise<PreparedTemporalLayer> {
    const { backend: b, coverage, depth, signal } = inputs;
    if (depth === undefined) {
      throw new Error('Volumetric cloud temporal plugin requires indexed scene depth.');
    }
    signal.throwIfAborted();
    const quality = this._options.quality ?? this._options.getConfiguration().quality;
    const profile = resolveCloudQualityProfile(quality, coverage.width, coverage.height);

    let scenePass: CloudScenePass | undefined;
    let highShellPass: CloudHighShellPass | undefined;
    let shadowPass: CloudShadowMapPass | undefined;
    let history: CloudTemporalHistory | undefined;
    let vertModule: ShaderModuleHandle | undefined;
    let fragModule: ShaderModuleHandle | undefined;
    let resolvePipe: PipelineHandle<GPURenderPipeline> | undefined;
    let emptyGroup: BindGroupRecord | undefined;
    let group0: BindGroupRecord | undefined;
    let group1: BindGroupRecord | undefined;
    let layerRef: PreparedCloudTemporalLayer | undefined;

    try {
      history = new CloudTemporalHistory(b, profile);
      scenePass = await CloudScenePass.create({
        backend: b,
        generation: this._options.generation,
        atmosphereView: this._options.atmosphereView,
        resolved: this._options.resolved,
        coverage,
        depth,
        profile,
        marchTargets: history.marchTargets,
        historyFrames: [
          { distView: history.frames[0].distView, completeView: history.frames[0].completeView },
          { distView: history.frames[1].distView, completeView: history.frames[1].completeView },
        ],
        marchCompleteView: history.marchTargets.completeView,
        signal,
      });
      signal.throwIfAborted();
      if (this._options.cloudShadow !== undefined) {
        shadowPass = await CloudShadowMapPass.create({
          backend: b,
          generation: this._options.generation,
          scenePass,
          getHighShellUniforms: () => layerRef?.highShellUniformsData,
          cloudProfile: profile,
          size: this._options.cloudShadow.size,
          nearSpanMetres: this._options.cloudShadow.nearSpanMetres,
          farSpanMetres: this._options.cloudShadow.farSpanMetres,
          signal,
        });
      } else {
        highShellPass = await CloudHighShellPass.create({
          backend: b,
          generation: this._options.generation,
          scenePass,
          atmosphereView: this._options.atmosphereView,
          resolved: this._options.resolved,
          depth,
          profile,
          frameTargets: makeHighShellFrameTargets(history),
          signal,
        });
      }
      signal.throwIfAborted();

      const resolveFragCode =
        scatteringUtilsCode + '\n' + cloudSceneCommonCode + '\n' + cloudTemporalResolveCode;
      const [vertSource, fragSource] = await Promise.all([
        createShaderSource({
          id: 'mapzeta/clouds/fullscreenUvVertex',
          stage: 'vertex',
          code: fullscreenUvVertexCode,
          entryPoints: ['mzFullscreenUvVertexMain'],
        }),
        createShaderSource({
          id: 'mapzeta/clouds/temporalResolve',
          stage: 'fragment',
          code: resolveFragCode,
          entryPoints: ['lcResolveFragmentMain'],
        }),
      ]);
      [vertModule, fragModule] = await Promise.all([
        b.shaderCompiler.acquireModule({ source: vertSource }),
        b.shaderCompiler.acquireModule({ source: fragSource }),
      ]);
      signal.throwIfAborted();

      const FS = GPUShaderStage.FRAGMENT;
      const texUnf = (binding: number): GPUBindGroupLayoutEntry => ({
        binding,
        visibility: FS,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      });
      const [emptyLayout, resolveLayout] = await Promise.all([
        b.bindGroupLayouts.getOrCreate({ entries: [] }),
        b.bindGroupLayouts.getOrCreate({
          entries: [texUnf(0), texUnf(1), texUnf(2), texUnf(3), texUnf(4), texUnf(5)],
        }),
      ]);
      const pipelineLayout = await b.pipelineLayouts.getOrCreate([
        scenePass.sharedLayout,
        emptyLayout,
        resolveLayout,
        emptyLayout,
      ]);
      resolvePipe = await b.pipelineCompiler.acquireRender({
        layout: pipelineLayout,
        vertex: { module: vertModule, entryPoint: 'mzFullscreenUvVertexMain' },
        fragment: {
          module: fragModule,
          entryPoint: 'lcResolveFragmentMain',
          constants: { lcTier: resolveCloudShaderTier(profile.quality) },
          targets: [
            { format: profile.colorFormat },
            { format: 'r32float' },
            { format: profile.completeFormat },
          ],
        },
        primitive: { topology: 'triangle-list' },
      });
      signal.throwIfAborted();

      const makeResolveGroup = (readIdx: 0 | 1): Promise<BindGroupRecord> => {
        const prev = history!.frames[readIdx];
        const march = history!.marchTargets;
        return b.bindGroups.getOrCreate({
          layout: resolveLayout,
          bindings: [
            { binding: 0, resource: b.resources.get(march.colorView) },
            { binding: 1, resource: b.resources.get(march.distView) },
            { binding: 2, resource: b.resources.get(march.completeView) },
            { binding: 3, resource: b.resources.get(prev.colorView) },
            { binding: 4, resource: b.resources.get(prev.distView) },
            { binding: 5, resource: b.resources.get(prev.completeView) },
          ],
        });
      };

      [emptyGroup, group0, group1] = await Promise.all([
        b.bindGroups.getOrCreate({ layout: emptyLayout, bindings: [] }),
        makeResolveGroup(0),
        makeResolveGroup(1),
      ]);
      signal.throwIfAborted();

      layerRef = new PreparedCloudTemporalLayer({
        backend: b,
        generation: this._options.generation,
        atmosphereView: this._options.atmosphereView,
        resolved: this._options.resolved,
        depth,
        scenePass,
        highShellPass,
        shadowPass,
        history,
        getConfiguration: this._options.getConfiguration,
        getSimTimeSec: this._options.getSimTimeSec,
        vertModule,
        fragModule,
        resolvePipe,
        emptyGroup,
        resolveGroups: [group0, group1],
      });
      return layerRef;
    } catch (error) {
      const rel = (g: BindGroupRecord | undefined): void => {
        if (g !== undefined) {
          b.bindGroups.release(g);
          if (b.bindGroups.getReferenceCount(g.key) === 0) {
            b.bindGroups.invalidate(g.key);
          }
        }
      };
      rel(group1);
      rel(group0);
      rel(emptyGroup);
      if (resolvePipe !== undefined) {
        b.pipelineCompiler.release(resolvePipe);
      }
      if (fragModule !== undefined) {
        b.shaderCompiler.release(fragModule);
      }
      if (vertModule !== undefined) {
        b.shaderCompiler.release(vertModule);
      }
      shadowPass?.destroy();
      highShellPass?.destroy();
      history?.destroy();
      scenePass?.destroy();
      throw error;
    }
  }
}
