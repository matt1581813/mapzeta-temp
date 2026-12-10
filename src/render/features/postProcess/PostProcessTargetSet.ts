// Plan-local lifetime aliasing adapted from accepted Cesium (Apache-2.0).
import { SceneColorTarget } from '../../gpu/SceneColorTarget.js';
import type { SceneColorOwner, SceneColorSnapshot, SceneColorFormat } from '../../gpu/SceneColorTarget.js';
import type { FrameGraphPlan } from '../../pipeline/frameGraph/FrameGraphPlan.js';
import type { PostProcessResource } from './PostProcessTypes.js';

interface Slot {
  readonly target: SceneColorTarget;
  snapshot: SceneColorSnapshot | undefined;
  last: number;
}
/** Bounded plan scratch, aliasing only disjoint exact-format/extent lifetimes; never a history pool or second GPU registry. */
export class PostProcessTargetSet {
  private readonly _slots: Slot[] = [];
  private readonly _bindings = new Map<string, SceneColorSnapshot>();
  byteLength = 0;
  /** Allocate a complete scratch candidate before a feature publishes its plan.
   * @param owner Existing Scene native allocation/view/retirement owner.
   * @param plan Actual compiled graph with exact first/last use indices.
   * @param resources Same declaration ids with creation-time physical extents/formats; imports/history remain borrowed.
   * @throws Error for unsupported transient resource/sample count or native creation failure; partial new targets retire.
   */
  constructor(
    owner: SceneColorOwner,
    plan: FrameGraphPlan,
    resources: ReadonlyMap<string, PostProcessResource>
  ) {
    const intervals = plan.resourceLifetimes.filter(
      (item) => item.resource.lifetime === 'transient' && item.firstPassIndex >= 0
    );
    intervals.sort((a, b) => a.firstPassIndex - b.firstPassIndex);
    try {
      for (const interval of intervals) {
        const resource = interval.resource;
        if (resource.resourceType !== 'texture') {
          throw new Error('Post-process scratch currently supports color textures only.');
        }
        const { width, height, format, sampleCount = 1 } = resources.get(resource.id)!.descriptor;
        if (sampleCount !== 1) {
          throw new Error('Post-process scratch requires single-sample color targets.');
        }
        let slot: Slot | undefined;
        // Strict inequality forbids sampling an old logical color and overwriting its storage in the same pass.
        for (const candidate of this._slots) {
          if (
            candidate.last < interval.firstPassIndex &&
            candidate.snapshot!.width === width &&
            candidate.snapshot!.height === height &&
            candidate.snapshot!.format === format
          ) {
            slot = candidate;
            break;
          }
        }
        // Modification:Codex,2026-10-31 — generic imported/history formats never allocate scratch;the actual color allocation entry still rejects unsupported transient formats.
        if (slot === undefined) {
          const target = new SceneColorTarget(owner);
          slot = { target, snapshot: undefined, last: -1 };
          this._slots.push(slot);
          const snapshot = target.prepare({ width, height, format: format as SceneColorFormat });
          target.publish(snapshot);
          slot.snapshot = snapshot;
          this.byteLength += snapshot.byteLength;
        }
        slot.last = interval.lastPassIndex;
        this._bindings.set(resource.id, slot.snapshot!);
      }
    } catch (error) {
      this.destroy();
      throw error;
    }
  }
  /**
   * @returns Physical scratch count, which can be smaller than the logical color count.
   */
  get textureCount(): number {
    return this._slots.length;
  }
  /**
   * @param resourceId Logical transient color.
   * @returns Existing borrowed target or undefined for imports/history/unused declarations; no allocation.
   */
  get(resourceId: string): SceneColorSnapshot | undefined {
    return this._bindings.get(resourceId);
  }
  /**
   * @returns No value; release only plan targets through the actual frame-safe owner, then drop aliases.
   */
  destroy(): void {
    for (const slot of this._slots) {
      slot.target.destroy();
    }
    this._slots.length = 0;
    this._bindings.clear();
    this.byteLength = 0;
  }
}
