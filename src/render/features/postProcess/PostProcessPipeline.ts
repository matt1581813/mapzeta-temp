// Original postprocess plan/frame/settlement boundary adapted from accepted Cesium (Apache-2.0).
import { FrameGraph } from '../../pipeline/frameGraph/FrameGraph.js';
import type { FrameGraphPlan } from '../../pipeline/frameGraph/FrameGraphPlan.js';
import { FrameGraphExecutor } from '../../pipeline/frameGraph/FrameGraphExecutor.js';
import type { FrameGraphStage } from '../../pipeline/frameGraph/FrameGraphExecutor.js';
import type { SceneColorOwner } from '../../gpu/SceneColorTarget.js';
import { PostProcessStageContract } from './PostProcessStageContract.js';
import { PostProcessTargetSet } from './PostProcessTargetSet.js';
import type { PostProcessResource, PostProcessStage, PostProcessFrame } from './PostProcessTypes.js';

/** The publishing feature owns consumers and releases them before this exact plan's scratch targets. */
export interface PostProcessPlan {
  readonly owner: PostProcessPipeline;
  readonly graph: FrameGraph;
  readonly execution: FrameGraphPlan;
  readonly executor: FrameGraphExecutor<PostProcessFrame>;
  readonly targets: PostProcessTargetSet;
  readonly settlements: readonly ((accepted: boolean) => void)[];
  released: boolean;
}
/** Receiver-local execution on the original Scene encoder, without a queue, timer, submit or GPU-fence wait. */
export class PostProcessPipeline {
  private readonly _plans = new Set<PostProcessPlan>();
  private readonly _frame: PostProcessFrame;
  private _framePlan: PostProcessPlan | undefined;
  private _encoder: GPUCommandEncoder | undefined;
  private _encoded = false;
  private _destroyed = false;
  planBuildCount = 0;
  /**
   * @param owner Existing Scene color/GPU ownership boundary; construction creates no GPU resources.
   */
  constructor(owner: SceneColorOwner) {
    this._frame = { context: owner, targets: undefined, depth: undefined };
  }
  /** Compile and allocate one structure candidate; consumers prepare separately before the feature adopts it.
   * @param options Actual stages with fixed color contracts and all named resource descriptors, including imported/history/presentation roles.
   * @returns Owner-bound complete graph, retained executor, bounded scratch and exact history callbacks.
   * @throws Error for illegal phase/domain/order/dependencies/history or native scratch allocation failure; existing plans remain live.
   */
  preparePlan(options: {
    readonly stages: readonly PostProcessStage[];
    readonly resources: readonly PostProcessResource[];
  }): PostProcessPlan {
    if (this._destroyed) {
      throw new Error('Post-process pipeline is destroyed.');
    }
    const graph = new FrameGraph();
    const resources = new Map<string, PostProcessResource>();
    for (const resource of options.resources) {
      graph.addResource(resource);
      resources.set(resource.id, resource);
    }
    const stages: FrameGraphStage<PostProcessFrame>[] = [];
    const settlements: ((accepted: boolean) => void)[] = [];
    let temporal = 0;
    let display = 0;
    let output = 0;
    let phase = -1;
    for (const stage of options.stages) {
      const contract = stage.contract;
      if (!(contract instanceof PostProcessStageContract) || typeof stage.encode !== 'function') {
        throw new Error('Post-process stages require a fixed contract and prepared encode method.');
      }
      if (contract.phaseOrder < phase) {
        throw new Error('Post-process phases must be ordered explicitly.');
      }
      phase = contract.phaseOrder;
      temporal += Number(contract.phase === 'temporal' || contract.phase === 'temporal-display-output');
      display += Number(
        contract.phase === 'display-transform' ||
          contract.phase === 'display-output' ||
          contract.phase === 'temporal-display-output'
      );
      output += Number(
        contract.phase === 'output-encode' ||
          contract.phase === 'display-output' ||
          contract.phase === 'temporal-display-output'
      );
      if (contract.phase === 'legacy-display' && options.stages.length !== 1) {
        throw new Error('Split fused environment composition before inserting temporal or other effects.');
      }
      const input = resources.get(contract.colorInput);
      const result = resources.get(contract.colorOutput);
      if (
        input === undefined ||
        result === undefined ||
        input.descriptor.domain !== contract.inputDomain ||
        result.descriptor.domain !== contract.outputDomain ||
        input.descriptor.resolution !== contract.inputResolution ||
        result.descriptor.resolution !== contract.outputResolution
      ) {
        throw new Error('Post-process resource domain/resolution does not match its stage contract.');
      }
      // Only this creation boundary checks the two distinct persistent linear histories of the actual MRT fusion.
      if (contract.phase === 'temporal-display-output') {
        for (const id of contract.writes) {
          if (id === contract.colorOutput) {
            continue;
          }
          const history = resources.get(id);
          if (
            history?.resourceType !== 'texture' ||
            history.lifetime !== 'history' ||
            history.descriptor.domain !== 'scene-linear'
          ) {
            throw new Error('Temporal display MRT auxiliary writes must be linear history textures.');
          }
        }
      }
      if (contract.history) {
        if (typeof stage.settleFrame !== 'function') {
          throw new Error('History stages require submission settlement.');
        }
        settlements.push(stage.settleFrame.bind(stage));
      }
      const pass = graph.addPass({
        name: contract.name,
        reads: contract.reads,
        writes: contract.writes,
        requiresSubmissionCommit: contract.history,
      });
      stages.push({ pass, encode: stage.encode.bind(stage) });
    }
    if (temporal > 1 || display > 1 || output > 1) {
      throw new Error(
        'Only one temporal reconstruction, display transform and output encode may run per view.'
      );
    }
    const last = options.stages.at(-1)?.contract;
    if (
      last === undefined ||
      (last.outputDomain !== 'srgb-encoded' && last.outputDomain !== 'display-encoded') ||
      last.outputResolution !== 'output'
    ) {
      throw new Error('Post-processing must end in one output-size encoded display color.');
    }
    const execution = graph.compile();
    const executor = new FrameGraphExecutor(execution, stages);
    const targets = new PostProcessTargetSet(this._frame.context, execution, resources);
    const plan: PostProcessPlan = {
      owner: this,
      graph,
      execution,
      executor,
      targets,
      settlements: Object.freeze(settlements),
      released: false,
    };
    this._plans.add(plan);
    this.planBuildCount++;
    return plan;
  }
  /** Capture borrowed inputs at the actual Scene frame boundary, without advancing history.
   * @param plan Feature's exact already-prepared plan, or undefined for the unchanged direct path.
   * @param encoder Original active Scene encoder; the pipeline never ends it.
   * @param depth Actual current Scene depth view when a consumer needs it; borrowed only until endFrame.
   * @returns No value; one frame container is reused, without resource creation or configuration validation.
   * @throws Error for a foreign/retired plan or overlapping captured frame.
   */
  beginFrame(plan: PostProcessPlan | undefined, encoder: GPUCommandEncoder, depth?: GPUTextureView): void {
    if (
      this._destroyed ||
      this._framePlan !== undefined ||
      (plan !== undefined && (plan.owner !== this || plan.released))
    ) {
      throw new Error('Invalid post-process plan or frame lifecycle.');
    }
    this._framePlan = plan;
    this._encoder = encoder;
    this._frame.targets = plan?.targets;
    this._frame.depth = depth;
    this._encoded = false;
  }
  /**
   * @returns No value; execute prepared native stages in order, or no work for direct/off.
   * @throws Native stage error or duplicate frame encoding.
   */
  encode(): void {
    const plan = this._framePlan;
    if (plan === undefined) {
      return;
    }
    if (this._encoded) {
      throw new Error('Post-process plan already encoded in this frame.');
    }
    this._encoded = true;
    plan.executor.encode(this._encoder!, this._frame);
  }
  /** Notify every history owner, then leave no borrowed encoder/target/depth reference in this frame.
   * @param submitted Actual original Backend acceptance, not encoding completion or presentation.
   * @returns No value; no wait or resource destruction occurs here.
   * @throws First settlement error after all independent history owners have received their notification.
   */
  endFrame(submitted: boolean): void {
    const plan = this._framePlan;
    const accepted = submitted && this._encoded;
    this._framePlan = undefined;
    this._encoder = undefined;
    this._frame.targets = undefined;
    this._frame.depth = undefined;
    this._encoded = false;
    let failure: unknown;
    if (plan !== undefined) {
      for (const settle of plan.settlements) {
        try {
          settle(accepted);
        } catch (error) {
          failure ??= error;
        }
      }
    }
    if (failure !== undefined) {
      throw failure;
    }
  }
  /**
   * @param plan Exact retired plan created here, after its consumers and frame have settled.
   * @returns No value; targets use existing frame-safe retirement.
   * @throws Error for a foreign or active plan.
   */
  releasePlan(plan: PostProcessPlan): void {
    if (plan.owner !== this || plan === this._framePlan) {
      throw new Error('Cannot release a foreign or active post-process plan.');
    }
    if (plan.released) {
      return;
    }
    plan.released = true;
    plan.targets.destroy();
    this._plans.delete(plan);
  }
  /**
   * @returns No value; release plans without touching their borrowed producers or concrete consumers.
   * @throws Error when a captured frame still needs settlement.
   */
  destroy(): void {
    if (this._framePlan !== undefined) {
      throw new Error('Settle the Scene frame before destroying post-processing.');
    }
    this._destroyed = true;
    for (const plan of this._plans) {
      this.releasePlan(plan);
    }
  }
}
