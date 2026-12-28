import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';

export type NaniteVisibilitySample = 'provisional' | 'referenceDepth' | 'settled';

export interface NaniteVisibilityBeginInput {
  readonly revision: number | undefined;
  readonly opaqueDepthRevision?: number | undefined;
  readonly dynamicOpaqueMotion?: boolean | undefined;
  readonly hasTemporal: boolean;
  readonly jitterIndex: number | undefined;
  readonly depth: SceneDepthSnapshot | undefined;
  readonly viewRevision: number | undefined;
  readonly projectionRevision: number | undefined;
}

export interface NaniteVisibilitySettleInput extends Omit<NaniteVisibilityBeginInput, 'jitterIndex'> {
  readonly hasClusterOcclusion: boolean;
  readonly historyValid: boolean;
  readonly finalHzbCaptured?: boolean | undefined;
  readonly interactiveClusterView: boolean;
  readonly drawsLength: number;
  readonly hasOcclusionCandidates: boolean;
}

/**
 * Scene-wide visibility & TAA phase 0/1 latch separated from WebGPUBackend.
 * Tracks scene-wide `opaqueDepthRevision` and enforces a 1-frame `pendingRecull` after new occluder
 * depth commits so stationary scenes never freeze at 0% occlusion while preserving TAA convergence.
 */
export class NaniteVisibilityState {
  reuseVisibility = false;
  captureReferenceDepth = false;
  resolveReferenceDepth = false;

  private _revision: number | undefined;
  private _opaqueDepthRevision = -1;
  private _view = -1;
  private _projection = -1;
  private _depth: SceneDepthSnapshot | undefined;
  private _hasTemporal = false;
  private _sample: NaniteVisibilitySample = 'provisional';
  private _glassDepthWasClusterOnly = false;
  private _pendingRecull = false;
  private _frameKeyChanged = false;

  get sample(): NaniteVisibilitySample {
    return this._sample;
  }

  get pendingRecull(): boolean {
    return this._pendingRecull;
  }

  beginFrame(input: NaniteVisibilityBeginInput): void {
    const opaqueRev = input.opaqueDepthRevision ?? 0;
    const dynamicMotion = Boolean(input.dynamicOpaqueMotion);
    const sameKey =
      input.revision !== undefined &&
      input.revision === this._revision &&
      opaqueRev === this._opaqueDepthRevision &&
      this._hasTemporal === input.hasTemporal &&
      this._depth === input.depth &&
      this._view === input.viewRevision &&
      this._projection === input.projectionRevision;

    this._frameKeyChanged = !sameKey;
    const needsRefresh = !sameKey || this._pendingRecull || dynamicMotion;
    this.captureReferenceDepth =
      sameKey && !this._pendingRecull && !dynamicMotion && this._sample !== 'settled' && input.jitterIndex === 0;
    this.resolveReferenceDepth =
      sameKey && !this._pendingRecull && !dynamicMotion && this._sample === 'referenceDepth' && input.jitterIndex === 1;
    this.reuseVisibility = !needsRefresh && !this.resolveReferenceDepth;
  }

  shouldSkipGlassOcclusion(drawsLength: number): boolean {
    return this.reuseVisibility && this._glassDepthWasClusterOnly && drawsLength === 0;
  }

  settle(submitted: boolean, input: NaniteVisibilitySettleInput): void {
    if (!submitted) {
      return;
    }
    const finalCaptured = input.finalHzbCaptured ?? input.historyValid;
    if (this._frameKeyChanged && input.hasClusterOcclusion && input.depth !== undefined) {
      // Newly landed occluders / camera / residency wrote fresh Final HZB this frame:
      // force 1 recull on the next stationary frame so newly occluded clusters drop out immediately.
      this._pendingRecull = finalCaptured;
    } else if (this._pendingRecull && !this.reuseVisibility && finalCaptured) {
      this._pendingRecull = false;
    }

    if (this.captureReferenceDepth) {
      this._sample = 'referenceDepth';
    } else if (this.resolveReferenceDepth && finalCaptured) {
      this._sample = 'settled';
    } else if (!this.reuseVisibility || this._sample === 'referenceDepth') {
      this._sample = 'provisional';
    }
    this._revision =
      input.hasClusterOcclusion &&
      input.depth &&
      (this.reuseVisibility || finalCaptured || input.interactiveClusterView)
        ? input.revision
        : undefined;
    this._opaqueDepthRevision = input.opaqueDepthRevision ?? 0;
    this._view = input.viewRevision ?? -1;
    this._projection = input.projectionRevision ?? -1;
    this._depth = input.depth;
    this._hasTemporal = input.hasTemporal;
    this._glassDepthWasClusterOnly = input.drawsLength === 0 && input.hasOcclusionCandidates;
    this._frameKeyChanged = false;
  }

  reset(): void {
    this._revision = undefined;
    this._opaqueDepthRevision = -1;
    this._view = -1;
    this._projection = -1;
    this._depth = undefined;
    this._hasTemporal = false;
    this._sample = 'provisional';
    this._glassDepthWasClusterOnly = false;
    this._pendingRecull = false;
    this._frameKeyChanged = false;
    this.reuseVisibility = false;
    this.captureReferenceDepth = false;
    this.resolveReferenceDepth = false;
  }
}
