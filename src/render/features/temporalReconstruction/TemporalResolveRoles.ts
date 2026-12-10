import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { PostProcessResource } from '../postProcess/PostProcessTypes.js';
import type { TemporalGeometry } from './TemporalGeometry.js';
import type { TemporalFrameState } from './TemporalFrameState.js';
import type { TemporalResolveConfiguration } from './TemporalResolveParameters.js';
import { TemporalResolveParameters } from './TemporalResolveParameters.js';
import { TemporalResolvePass } from './TemporalResolvePass.js';
import type { TemporalTarget } from './TemporalHistory.js';

/** Standalone resolve readers; ordinary HDR uses the fused display strategy and only shares these resource descriptions. */
export class TemporalResolveRoles {
  private readonly _passes: TemporalResolvePass[] = [];
  private readonly _parameters: TemporalResolveParameters;
  /**
   * @private Capture only admitted actual owners and one fixed source view.
   */
  private constructor(
    readonly geometry: TemporalGeometry,
    private readonly _state: TemporalFrameState,
    configuration: TemporalResolveConfiguration
  ) {
    this._parameters = new TemporalResolveParameters(geometry.history, configuration);
  }
  /**
   * @param backend Existing sole GPU owner.
   * @param geometry Actual extent's prepared geometry/history.
   * @param source One shared commonHDR target.
   * @param state Accepted photometric continuity.
   * @param configuration Admitted AA controls.
   * @param signal Record-local native cancellation.
   * @returns Both immutable native roles,without submitting.
   * @throws Native preparation failure after partial reader cleanup.
   */
  static async create(
    backend: WebGPUBackend,
    geometry: TemporalGeometry,
    source: { readonly view: GPUTextureView },
    state: TemporalFrameState,
    configuration: TemporalResolveConfiguration,
    signal: AbortSignal,
    presentationFormat?: GPUTextureFormat,
    linearSdr = false
  ): Promise<TemporalResolveRoles> {
    const owner = new TemporalResolveRoles(geometry, state, configuration);
    const h = geometry.history;
    try {
      for (const role of [0, 1] as const) {
        const read = h.frames[role];
        const output = h.frames[role === 0 ? 1 : 0];
        const pass = new TemporalResolvePass(backend, {
          sources: [source.view, h.motion.view, h.surface.view, read.color.view, read.depth.view],
          output: { color: output.color.view, depth: output.depth.view },
          values: owner._parameters.values,
          ...(presentationFormat ? { presentationFormat, linearSdr } : {}),
          signal,
        });
        owner._passes.push(pass);
        await pass.prepare();
      }
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /**
   * @param configuration New admitted numeric controls.
   * @returns No value;keeps targets,roles and uniform storage.
   */
  configure(configuration: TemporalResolveConfiguration): void {
    this._parameters.configure(configuration);
  }
  /**
   * @param encoder Sole current Scene encoder.
   * @param role Actual history readIndex,matching this plan's fixed declarations.
   * @param raster Actual current jittered FrameView loan.
   * @returns No value;only this frame's numeric values are packed.
   * @throws Native pass/uniform error.
   */
  encode(
    encoder: GPUCommandEncoder,
    role: 0 | 1,
    raster: FrameView,
    presentation?: GPURenderPassColorAttachment['view']
  ): void {
    this._parameters.update(
      raster,
      this._state.weight,
      this._state.groundScale,
      this._state.skyScale,
      this._state.flags
    );
    this._passes[role]!.encode(encoder, presentation);
  }
  /**
   * @param geometry Actual fixed history owner.
   * @param role Fixed read pairing.
   * @returns Original six persistent/history logical dependencies;no scratch targets or runtime key serialization.
   */
  static resources(geometry: Pick<TemporalGeometry, 'history'>, role: 0 | 1): PostProcessResource[] {
    const h = geometry.history;
    const read = h.frames[role];
    const write = h.frames[role === 0 ? 1 : 0];
    return [
      _resource('temporalMotion', h.motion, 'internal'),
      _resource('temporalSurface', h.surface, 'internal'),
      _resource('historyColor', read.color, 'output'),
      _resource('historyDepth', read.depth, 'internal'),
      _resource('temporalColor', write.color, 'output'),
      _resource('temporalDepth', write.depth, 'internal'),
    ];
  }
  /**
   * @returns No value;release actual native readers before their borrowed commonHDR and history parents.
   */
  destroy(): void {
    for (const pass of this._passes) {
      pass.destroy();
    }
    this._passes.length = 0;
  }
}
/**
 * @private Declare actual existing history storage at plan creation;the frame graph does not allocate or rotate these targets.
 */
function _resource(
  id: string,
  target: TemporalTarget,
  resolution: 'internal' | 'output'
): PostProcessResource {
  return {
    id,
    resourceType: 'texture',
    lifetime: 'history',
    descriptor: {
      domain: 'scene-linear',
      resolution,
      width: target.width,
      height: target.height,
      format: target.format,
      sampleCount: 1,
    },
  };
}
