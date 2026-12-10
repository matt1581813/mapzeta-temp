// Resource hazard order, stable topological selection and exact lifetimes adapted from
// Cesium's accepted FrameGraphExecutionPlan. Frozen source/SHA: artifacts/migration/frameGraphPlan/reference.
import type {
  GraphDependency,
  GraphPass,
  GraphResource,
  GraphResourceLifetime,
  GraphResourceReference,
} from './FrameGraphTypes.js';

/** A prepared logical graph, without devices, command buffers, timers or a second submission ledger. */
export class FrameGraphPlan {
  readonly passes: readonly GraphPass[];
  readonly dependencies: readonly GraphDependency[];
  readonly resourceLifetimes: readonly GraphResourceLifetime[];
  readonly importedResources: readonly GraphResource[];
  readonly commitPasses: readonly GraphPass[];
  private readonly _lifetimes = new Map<string, GraphResourceLifetime>();
  /** Compile actual graph consistency at its preparation boundary.
   * @param resources Immutable identities captured once by the owning builder.
   * @param passes Immutable declarations in original insertion order.
   * @throws Error for missing/foreign/ambiguous dependencies, resource hazards, invalid logical attachments or cycles.
   */
  constructor(resources: readonly GraphResource[], passes: readonly GraphPass[]) {
    const lookup = new Map(resources.map((resource) => [resource.id, resource]));
    const indices = new Map(passes.map((pass, index) => [pass, index]));
    const names = new Map<string, GraphPass[]>();
    const adjacency = new Map(passes.map((pass) => [pass, new Set<GraphPass>()]));
    const indegrees = new Map(passes.map((pass) => [pass, 0]));
    const dependencies: GraphDependency[] = [];
    const lastWriters = new Map<string, GraphPass>();
    const readers = new Map<string, Set<GraphPass>>();
    for (const pass of passes) {
      let matches = names.get(pass.name);
      if (matches === undefined) {
        matches = [];
        names.set(pass.name, matches);
      }
      matches.push(pass);
    }
    for (const pass of passes) {
      for (const reference of pass.dependsOn) {
        _edge(
          _dependency(reference, passes, indices, names),
          pass,
          'explicit',
          adjacency,
          indegrees,
          dependencies
        );
      }
      for (const id of pass.attachmentResources) {
        if (_resource(id, pass, lookup).resourceType !== 'texture') {
          throw new Error(`FrameGraph attachment ${id} must be a texture.`);
        }
      }
      for (const access of pass.reads) {
        const resource = _resource(access.resource, pass, lookup);
        const writer = lastWriters.get(resource.id);
        if (writer === undefined && !resource.isImported) {
          throw new Error(
            `FrameGraph pass ${pass.name} reads transient resource ${resource.id} before it is written.`
          );
        }
        if (writer !== undefined && writer !== pass) {
          _edge(writer, pass, 'read-after-write:' + resource.id, adjacency, indegrees, dependencies);
        }
        let users = readers.get(resource.id);
        if (users === undefined) {
          users = new Set();
          readers.set(resource.id, users);
        }
        users.add(pass);
      }
      for (const access of pass.writes) {
        const resource = _resource(access.resource, pass, lookup);
        const writer = lastWriters.get(resource.id);
        if (writer !== undefined && writer !== pass) {
          _edge(writer, pass, 'write-after-write:' + resource.id, adjacency, indegrees, dependencies);
        }
        const users = readers.get(resource.id);
        if (users !== undefined) {
          for (const reader of users) {
            if (reader !== pass) {
              _edge(reader, pass, 'write-after-read:' + resource.id, adjacency, indegrees, dependencies);
            }
          }
          users.clear();
        }
        lastWriters.set(resource.id, pass);
      }
    }
    const ordered = _sort(passes, adjacency, indegrees);
    this.passes = Object.freeze(ordered);
    this.dependencies = Object.freeze(dependencies);
    this.resourceLifetimes = _lifetimes(resources, ordered);
    for (const lifetime of this.resourceLifetimes) {
      this._lifetimes.set(lifetime.resource.id, lifetime);
    }
    this.importedResources = Object.freeze(resources.filter((resource) => resource.isImported));
    this.commitPasses = Object.freeze(ordered.filter((pass) => pass.requiresSubmissionCommit));
    Object.freeze(this);
  }
  /**
   * @param resource Registered identity or logical id.
   * @returns Exact immutable lifetime, or undefined for an unregistered id.
   */
  getResourceLifetime(resource: GraphResourceReference): GraphResourceLifetime | undefined {
    return this._lifetimes.get(typeof resource === 'string' ? resource : resource.id);
  }
}

/**
 * @private Resolve an explicit declaration-order index, unique name or graph-owned pass identity.
 * @param reference Prepared reference union.
 * @param passes Original declarations.
 * @param indices Exact owner identities.
 * @param names Diagnostic name cohorts.
 * @returns Existing prerequisite pass.
 * @throws Error for missing, foreign or ambiguous references.
 */
function _dependency(
  reference: string | number | GraphPass,
  passes: readonly GraphPass[],
  indices: ReadonlyMap<GraphPass, number>,
  names: ReadonlyMap<string, readonly GraphPass[]>
): GraphPass {
  if (typeof reference === 'number') {
    const pass = passes[reference];
    if (pass === undefined) {
      throw new Error(`FrameGraph dependency index ${reference} does not exist.`);
    }
    return pass;
  }
  if (typeof reference === 'string') {
    const matches = names.get(reference);
    if (matches === undefined) {
      throw new Error(`FrameGraph dependency ${reference} does not exist.`);
    }
    if (matches.length !== 1) {
      throw new Error(`FrameGraph dependency ${reference} is ambiguous. Use a pass identity or index.`);
    }
    return matches[0]!;
  }
  if (!indices.has(reference)) {
    throw new Error('FrameGraph dependency does not belong to the graph.');
  }
  return reference;
}
/**
 * @private Resolve real graph structure, after all creation inputs have already been captured.
 */
function _resource(id: string, pass: GraphPass, lookup: ReadonlyMap<string, GraphResource>): GraphResource {
  const resource = lookup.get(id);
  if (resource === undefined) {
    throw new Error(`FrameGraph pass ${pass.name} references unregistered resource ${id}.`);
  }
  return resource;
}
/**
 * @private Add one real ordering edge, retaining the first diagnostic reason like the original plan.
 * @param before Prerequisite.
 * @param after Consumer.
 * @param reason Hazard/explicit role.
 * @param adjacency Prepared edge sets.
 * @param indegrees Inbound counts.
 * @param dependencies Output diagnostics.
 * @returns No value; duplicate resource hazards do not duplicate an edge.
 * @throws Error for a self dependency.
 */
function _edge(
  before: GraphPass,
  after: GraphPass,
  reason: string,
  adjacency: Map<GraphPass, Set<GraphPass>>,
  indegrees: Map<GraphPass, number>,
  dependencies: GraphDependency[]
): void {
  if (before === after) {
    throw new Error(`FrameGraph pass ${after.name} cannot depend on itself.`);
  }
  const outgoing = adjacency.get(before)!;
  if (outgoing.has(after)) {
    return;
  }
  outgoing.add(after);
  indegrees.set(after, indegrees.get(after)! + 1);
  dependencies.push(Object.freeze({ before, after, reason }));
}
/**
 * @private Preserve original declaration-order tie breaking in a bounded preparation-only graph walk.
 * @param passes Original declarations.
 * @param adjacency Prepared directed edges.
 * @param indegrees Remaining inbound counts.
 * @returns New stable ordered array.
 * @throws Error for an actual dependency cycle.
 */
function _sort(
  passes: readonly GraphPass[],
  adjacency: ReadonlyMap<GraphPass, ReadonlySet<GraphPass>>,
  indegrees: Map<GraphPass, number>
): GraphPass[] {
  const ordered: GraphPass[] = [];
  const emitted = new Set<GraphPass>();
  while (ordered.length < passes.length) {
    let next: GraphPass | undefined;
    for (const candidate of passes) {
      if (!emitted.has(candidate) && indegrees.get(candidate) === 0) {
        next = candidate;
        break;
      }
    }
    if (next === undefined) {
      throw new Error(
        'FrameGraph contains a dependency cycle involving: ' +
          passes
            .filter((pass) => !emitted.has(pass))
            .map((pass) => pass.name)
            .join(', ')
      );
    }
    emitted.add(next);
    ordered.push(next);
    for (const after of adjacency.get(next)!) {
      indegrees.set(after, indegrees.get(after)! - 1);
    }
  }
  return ordered;
}
/**
 * @private Count each resource once per ordered pass, including simultaneous attachment read/write.
 * @param resources Graph registration order.
 * @param passes Compiled stable pass order.
 * @returns Frozen exact lifetime records; unused resources retain -1 indices.
 */
function _lifetimes(
  resources: readonly GraphResource[],
  passes: readonly GraphPass[]
): readonly GraphResourceLifetime[] {
  const records = new Map(
    resources.map((resource) => [
      resource.id,
      {
        resource,
        firstPassIndex: -1,
        lastPassIndex: -1,
        firstPass: undefined as GraphPass | undefined,
        lastPass: undefined as GraphPass | undefined,
        usageCount: 0,
      },
    ])
  );
  for (let index = 0; index < passes.length; index++) {
    const pass = passes[index]!;
    const used = new Set<string>();
    for (const access of pass.reads) {
      used.add(access.resource);
    }
    for (const access of pass.writes) {
      used.add(access.resource);
    }
    for (const id of used) {
      const record = records.get(id)!;
      if (record.firstPassIndex === -1) {
        record.firstPassIndex = index;
        record.firstPass = pass;
      }
      record.lastPassIndex = index;
      record.lastPass = pass;
      record.usageCount++;
    }
  }
  return Object.freeze([...records.values()].map((record) => Object.freeze(record)));
}
