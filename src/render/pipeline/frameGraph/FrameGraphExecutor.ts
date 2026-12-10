import type { FrameGraphPlan } from './FrameGraphPlan.js';
import type { GraphPass } from './FrameGraphTypes.js';

/** Actual receiver-local stage bound to a prepared graph identity; it encodes on the caller's sole native frame encoder. */
export interface FrameGraphStage<T> {
  readonly pass: GraphPass;
  encode(encoder: GPUCommandEncoder, frame: T): void;
}

/** Prepared local execution order. Owns no encoder, resources, queue, timers or submission/retirement state. */
export class FrameGraphExecutor<T> {
  private readonly _encoders: readonly ((encoder: GPUCommandEncoder, frame: T) => void)[];
  /** Bind actual stage methods once, preserving their receiver even if the source object is later changed.
   * @param plan Immutable compiled graph for this exact structure.
   * @param stages Complete actual GPU-stage bindings, in any order. Planned vocabulary entries without real work are not bindings.
   * @throws Error for missing, duplicate or foreign stage identities at this preparation boundary.
   */
  constructor(
    readonly plan: FrameGraphPlan,
    stages: readonly FrameGraphStage<T>[]
  ) {
    const passes = new Set(plan.passes);
    const bound = new Map<GraphPass, (encoder: GPUCommandEncoder, frame: T) => void>();
    for (const stage of stages) {
      if (!passes.has(stage.pass)) {
        throw new Error('FrameGraph stage does not belong to this plan.');
      }
      if (bound.has(stage.pass)) {
        throw new Error('FrameGraph stage has duplicate bindings.');
      }
      bound.set(stage.pass, stage.encode.bind(stage));
    }
    const encoders: ((encoder: GPUCommandEncoder, frame: T) => void)[] = [];
    for (const pass of plan.passes) {
      const encode = bound.get(pass);
      if (encode === undefined) {
        throw new Error('FrameGraph stage binding is missing: ' + pass.name);
      }
      encoders.push(encode);
    }
    this._encoders = Object.freeze(encoders);
    Object.freeze(this);
  }
  /** Encode prepared local work on the existing transaction, with no rebuilding, parameter checks or new callback capture.
   * @param encoder Caller-owned active GPUCommandEncoder, never ended/submitted by this executor.
   * @param frame Caller-owned current frame inputs; the executor does not retain or clone them.
   * @returns No value; each stage's actual render/compute/copy work follows compiled order.
   * @throws The original encoding failure immediately; the caller's FrameTransaction owns discard and retirement.
   */
  encode(encoder: GPUCommandEncoder, frame: T): void {
    for (const encode of this._encoders) {
      encode(encoder, frame);
    }
  }
}
