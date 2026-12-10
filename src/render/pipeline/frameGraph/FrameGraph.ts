import { FrameGraphPlan } from './FrameGraphPlan.js';
import type {
  GraphAccess,
  GraphAccessInput,
  GraphPass,
  GraphPassInput,
  GraphResource,
  GraphResourceInput,
  GraphResourceReference,
} from './FrameGraphTypes.js';

/** Structure-owned logical preparation builder. Compiles on actual structural changes, never takes over Scene submission. */
export class FrameGraph {
  private readonly _resources: GraphResource[] = [];
  private readonly _resourcesById = new Map<string, GraphResource>();
  private readonly _passes: GraphPass[] = [];
  private _plan: FrameGraphPlan | undefined;
  /** Capture an internal typed declaration without retaining GPU objects or mutable option arrays.
   * @param options New logical id, texture/buffer role, lifetime and resource generation.
   * @returns Immutable graph-owned resource identity.
   * @throws Error when a logical id is already registered. External wire/config data is admitted by its own receiving boundary.
   */
  addResource(options: GraphResourceInput): GraphResource {
    if (this._resourcesById.has(options.id)) {
      throw new Error(`FrameGraph resource ${options.id} is already registered.`);
    }
    const lifetime = options.lifetime ?? 'transient';
    const resource: GraphResource = Object.freeze({
      id: options.id,
      resourceType: options.resourceType,
      lifetime,
      generation: options.generation ?? 0,
      isImported: lifetime !== 'transient',
    });
    this._resources.push(resource);
    this._resourcesById.set(resource.id, resource);
    this._plan = undefined;
    return resource;
  }
  /**
   * @param id Exact registered logical id.
   * @returns The actual immutable resource, or undefined.
   */
  getResource(id: string): GraphResource | undefined {
    return this._resourcesById.get(id);
  }
  /** Capture explicit accesses and logical attachment hazards once, before any frame consumes the plan.
   * @param options Typed declaration with logical reads/writes/dependencies and optional attachment operations.
   * @returns Immutable pass identity usable by later explicit dependencies.
   * @throws Never; cross-resource consistency is checked together at compile, after declarations are complete.
   */
  addPass(options: GraphPassInput): GraphPass {
    const reads = (options.reads ?? []).map(_captureAccess);
    const writes = (options.writes ?? []).map(_captureAccess);
    const attachmentResources: string[] = [];
    for (const color of options.attachments?.colors ?? []) {
      const resource = _resourceId(color.resource);
      attachmentResources.push(resource);
      if (color.loadOp === 'load') {
        reads.push(Object.freeze({ resource, usage: 'attachment-load' }));
      }
      writes.push(Object.freeze({ resource, usage: 'attachment-store' }));
      if (color.resolveTarget !== undefined) {
        const target = _resourceId(color.resolveTarget);
        attachmentResources.push(target);
        writes.push(Object.freeze({ resource: target, usage: 'resolve-target' }));
      }
    }
    const depth = options.attachments?.depthStencil;
    if (depth !== undefined) {
      const resource = _resourceId(depth.resource);
      attachmentResources.push(resource);
      const hasDepth =
        depth.depthLoadOp !== undefined ||
        depth.depthStoreOp !== undefined ||
        depth.depthReadOnly !== undefined;
      const hasStencil =
        depth.stencilLoadOp !== undefined ||
        depth.stencilStoreOp !== undefined ||
        depth.stencilReadOnly !== undefined;
      if (
        depth.depthReadOnly === true ||
        depth.stencilReadOnly === true ||
        depth.depthLoadOp === 'load' ||
        depth.stencilLoadOp === 'load'
      ) {
        reads.push(Object.freeze({ resource, usage: 'depth-stencil-load' }));
      }
      // A read-only depth aspect must not hide a writable stencil aspect sharing this texture.
      if (
        (!hasDepth && !hasStencil) ||
        (hasDepth && depth.depthReadOnly !== true) ||
        (hasStencil && depth.stencilReadOnly !== true)
      ) {
        writes.push(Object.freeze({ resource, usage: 'depth-stencil-store' }));
      }
    }
    const pass: GraphPass = Object.freeze({
      id: this._passes.length,
      name: options.name,
      type: options.type ?? 'render',
      reads: Object.freeze(reads),
      writes: Object.freeze(writes),
      attachmentResources: Object.freeze(attachmentResources),
      dependsOn: Object.freeze([...(options.dependsOn ?? [])]),
      requiresSubmissionCommit: options.requiresSubmissionCommit ?? false,
    });
    this._passes.push(pass);
    this._plan = undefined;
    return pass;
  }
  /** Prepare deterministic ordering and lifetimes only when structure changes.
   * @returns The retained immutable plan. The caller's existing FrameTransaction remains the only submit/settlement owner.
   * @throws Error for unresolved resources/dependencies, invalid attachments, read-before-write or cycles.
   */
  compile(): FrameGraphPlan {
    return (this._plan ??= new FrameGraphPlan(this._resources, this._passes));
  }
}

/**
 * @private Normalize the typed logical-reference union at creation, never during rendering.
 */
function _resourceId(reference: GraphResourceReference): string {
  return typeof reference === 'string' ? reference : reference.id;
}
/**
 * @private Capture a source/access union as one immutable resource/usage record.
 */
function _captureAccess(input: GraphAccessInput): GraphAccess {
  if (typeof input === 'string') {
    return Object.freeze({ resource: input, usage: undefined });
  }
  if ('resource' in input) {
    return Object.freeze({ resource: _resourceId(input.resource), usage: input.usage });
  }
  return Object.freeze({ resource: input.id, usage: undefined });
}
