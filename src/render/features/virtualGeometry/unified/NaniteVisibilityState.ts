import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';

export type NaniteVisibilitySample = 'provisional' | 'referenceDepth' | 'settled';

export interface NaniteVisibilityBeginInput {
  readonly revision: number | undefined;
  readonly hasTemporal: boolean;
  readonly jitterIndex: number | undefined;
  readonly depth: SceneDepthSnapshot | undefined;
  readonly viewRevision: number | undefined;
  readonly projectionRevision: number | undefined;
}

export interface NaniteVisibilitySettleInput extends Omit<NaniteVisibilityBeginInput, 'jitterIndex'> {
  readonly hasClusterOcclusion: boolean;
  readonly historyValid: boolean;
  readonly interactiveClusterView: boolean;
  readonly drawsLength: number;
  readonly hasOcclusionCandidates: boolean;
}

/**
 * TAA phase 0/1 visibility latch separated from WebGPUBackend.
 * Locks cluster visibility across subpixel jitter frames once depth/projection settles.
 */
export class NaniteVisibilityState {
  reuseVisibility = false;
  captureReferenceDepth = false;
  resolveReferenceDepth = false;

  private _revision: number | undefined;
  private _view = -1;
  private _projection = -1;
  private _depth: SceneDepthSnapshot | undefined;
  private _hasTemporal = false;
  private _sample: NaniteVisibilitySample = 'provisional';
  private _glassDepthWasClusterOnly = false;

  get sample(): NaniteVisibilitySample {
    return this._sample;
  }

  beginFrame(input: NaniteVisibilityBeginInput): void {
    const sameVisibility =
      input.revision !== undefined &&
      input.revision === this._revision &&
      this._hasTemporal === input.hasTemporal &&
      this._depth === input.depth &&
      this._view === input.viewRevision &&
      this._projection === input.projectionRevision;
    this.captureReferenceDepth = sameVisibility && this._sample !== 'settled' && input.jitterIndex === 0;
    this.resolveReferenceDepth =
      sameVisibility && this._sample === 'referenceDepth' && input.jitterIndex === 1;
    this.reuseVisibility = sameVisibility && !this.resolveReferenceDepth;
  }

  shouldSkipGlassOcclusion(drawsLength: number): boolean {
    return this.reuseVisibility && this._glassDepthWasClusterOnly && drawsLength === 0;
  }

  settle(submitted: boolean, input: NaniteVisibilitySettleInput): void {
    if (!submitted) {
      return;
    }
    if (this.captureReferenceDepth) {
      this._sample = 'referenceDepth';
    } else if (this.resolveReferenceDepth && input.historyValid) {
      this._sample = 'settled';
    } else if (!this.reuseVisibility || this._sample === 'referenceDepth') {
      this._sample = 'provisional';
    }
    this._revision =
      input.hasClusterOcclusion &&
      input.depth &&
      (this.reuseVisibility || input.historyValid || input.interactiveClusterView)
        ? input.revision
        : undefined;
    this._view = input.viewRevision ?? -1;
    this._projection = input.projectionRevision ?? -1;
    this._depth = input.depth;
    this._hasTemporal = input.hasTemporal;
    this._glassDepthWasClusterOnly = input.drawsLength === 0 && input.hasOcclusionCandidates;
  }

  reset(): void {
    this._revision = undefined;
    this._view = -1;
    this._projection = -1;
    this._depth = undefined;
    this._hasTemporal = false;
    this._sample = 'provisional';
    this._glassDepthWasClusterOnly = false;
    this.reuseVisibility = false;
    this.captureReferenceDepth = false;
    this.resolveReferenceDepth = false;
  }
}
