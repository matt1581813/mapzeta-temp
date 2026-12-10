import assert from 'node:assert/strict';
import test from 'node:test';
import { FrameGraph } from '../../../src/render/pipeline/frameGraph/FrameGraph.js';

/** Original: graph RAW dependency, imported/presentation identity, commit cohort and exact transient lifetimes. */
test('builds resource dependencies and transient lifetimes', () => {
  const graph = new FrameGraph();
  const source = graph.addResource({
    id: 'source',
    resourceType: 'texture',
    lifetime: 'imported',
    generation: 3,
  });
  const lighting = graph.addResource({ id: 'lighting', resourceType: 'texture' });
  const presentation = graph.addResource({
    id: 'presentation',
    resourceType: 'texture',
    lifetime: 'presentation',
  });
  const shade = graph.addPass({ name: 'shade', type: 'render', reads: [source], writes: [lighting] });
  const present = graph.addPass({
    name: 'present',
    reads: [{ resource: lighting, usage: 'sampled-texture' }],
    writes: [presentation],
    requiresSubmissionCommit: true,
  });
  const plan = graph.compile();
  assert.deepEqual(plan.passes, [shade, present]);
  assert.equal(plan.dependencies.length, 1);
  assert.equal(plan.dependencies[0]!.reason, 'read-after-write:lighting');
  assert.deepEqual(plan.importedResources, [source, presentation]);
  assert.deepEqual(plan.commitPasses, [present]);
  assert.equal(plan.getResourceLifetime(source)!.firstPassIndex, 0);
  assert.equal(plan.getResourceLifetime(source)!.lastPassIndex, 0);
  assert.equal(plan.getResourceLifetime(lighting)!.firstPassIndex, 0);
  assert.equal(plan.getResourceLifetime(lighting)!.lastPassIndex, 1);
  assert.equal(plan.getResourceLifetime('presentation')!.firstPassIndex, 1);
  assert.equal(source.generation, 3);
});
/** Original: declaration order breaks each new topological tie, including a dependency declared later. */
test('uses stable topological ordering for explicit dependencies', () => {
  const graph = new FrameGraph();
  const consumer = graph.addPass({ name: 'consumer', dependsOn: ['producer'] });
  const independent = graph.addPass({ name: 'independent' });
  const producer = graph.addPass({ name: 'producer' });
  assert.deepEqual(graph.compile().passes, [independent, producer, consumer]);
});
/** Original: attachment loads read prior content, every attachment writes, and resolve has its own logical lifetime. */
test('derives attachment load store and resolve accesses', () => {
  const graph = new FrameGraph();
  const color = graph.addResource({ id: 'color', resourceType: 'texture' });
  const resolved = graph.addResource({ id: 'resolved', resourceType: 'texture' });
  const clear = graph.addPass({
    name: 'clear-color',
    attachments: { colors: [{ resource: color, loadOp: 'clear', storeOp: 'store' }] },
  });
  const composite = graph.addPass({
    name: 'composite',
    attachments: {
      colors: [{ resource: color, resolveTarget: resolved, loadOp: 'load', storeOp: 'store' }],
    },
  });
  const plan = graph.compile();
  assert.deepEqual(plan.passes, [clear, composite]);
  assert.equal(plan.getResourceLifetime(color)!.usageCount, 2);
  assert.equal(plan.getResourceLifetime(resolved)!.firstPassIndex, 1);
  assert.ok(
    plan.dependencies.some((dependency) => dependency.before === clear && dependency.after === composite)
  );
});
/** Original: a missing resource or transient read without earlier declaration-order production must fail preparation. */
test('rejects transient reads before writes and unregistered resources', () => {
  const early = new FrameGraph();
  early.addResource({ id: 'transient-depth', resourceType: 'texture' });
  early.addPass({ name: 'sample-depth', reads: ['transient-depth'] });
  assert.throws(() => early.compile(), /before it is written/);
  const missing = new FrameGraph();
  missing.addPass({ name: 'unknown', writes: ['missing'] });
  assert.throws(() => missing.compile(), /unregistered resource missing/);
});
/** Original: graph cycles and ambiguous dependency names are real preparation errors. */
test('rejects dependency cycles and ambiguous pass names', () => {
  const cycle = new FrameGraph();
  cycle.addPass({ name: 'first', dependsOn: ['second'] });
  cycle.addPass({ name: 'second', dependsOn: ['first'] });
  assert.throws(() => cycle.compile(), /dependency cycle/);
  const ambiguous = new FrameGraph();
  ambiguous.addPass({ name: 'shared' });
  ambiguous.addPass({ name: 'shared' });
  ambiguous.addPass({ name: 'consumer', dependsOn: ['shared'] });
  assert.throws(() => ambiguous.compile(), /ambiguous/);
});
/** Supplemental: imported input is readable, writes follow all readers, and the last writer serializes later versions. */
test('preserves read after write write after read and write after write hazards', () => {
  const graph = new FrameGraph();
  const data = graph.addResource({ id: 'data', resourceType: 'buffer', lifetime: 'persistent' });
  const read = graph.addPass({ name: 'read-old', reads: [data] });
  const write = graph.addPass({ name: 'write-new', writes: [data] });
  const next = graph.addPass({ name: 'write-next', writes: [data] });
  const readNext = graph.addPass({ name: 'read-next', reads: [data] });
  const plan = graph.compile();
  assert.deepEqual(
    plan.dependencies.map((edge) => [edge.before, edge.after, edge.reason]),
    [
      [read, write, 'write-after-read:data'],
      [write, next, 'write-after-write:data'],
      [next, readNext, 'read-after-write:data'],
    ]
  );
});
/** Supplemental: read-only depth does not invent a write; stencil and depth have independent read/write roles. */
test('retains independent depth stencil and read only access rules', () => {
  const graph = new FrameGraph();
  const depth = graph.addResource({ id: 'depth', resourceType: 'texture' });
  const initial = graph.addPass({
    name: 'depth-clear',
    attachments: { depthStencil: { resource: depth, depthLoadOp: 'clear', depthStoreOp: 'store' } },
  });
  const read = graph.addPass({
    name: 'depth-read',
    attachments: { depthStencil: { resource: depth, depthReadOnly: true } },
  });
  const last = graph.addPass({
    name: 'depth-replace',
    attachments: { depthStencil: { resource: depth, depthLoadOp: 'clear', depthStoreOp: 'store' } },
  });
  const plan = graph.compile();
  assert.equal(read.reads.length, 1);
  assert.equal(read.writes.length, 0);
  assert.equal(plan.getResourceLifetime(depth)!.usageCount, 3);
  assert.ok(
    plan.dependencies.some(
      (edge) => edge.before === read && edge.after === last && edge.reason === 'write-after-read:depth'
    )
  );
  assert.ok(plan.dependencies.some((edge) => edge.before === initial && edge.after === read));
  const mixed = new FrameGraph();
  const both = mixed.addResource({ id: 'both', resourceType: 'texture', lifetime: 'persistent' });
  const pass = mixed.addPass({
    name: 'stencil',
    attachments: {
      depthStencil: {
        resource: both,
        depthReadOnly: true,
        stencilLoadOp: 'clear',
        stencilStoreOp: 'store',
      },
    },
  });
  assert.equal(pass.reads.length, 1);
  assert.equal(pass.writes.length, 1);
  assert.equal(mixed.compile().getResourceLifetime(both)!.usageCount, 1);
});
/** Supplemental: explicit index/object references are valid only within the owning graph. */
test('resolves exact index and pass identities and rejects foreign references', () => {
  const graph = new FrameGraph();
  const first = graph.addPass({ name: 'first' });
  const byIndex = graph.addPass({ name: 'index', dependsOn: [0] });
  const byIdentity = graph.addPass({ name: 'identity', dependsOn: [first] });
  const plan = graph.compile();
  assert.deepEqual(plan.passes, [first, byIndex, byIdentity]);
  const foreign = new FrameGraph();
  foreign.addPass({ name: 'foreign', dependsOn: [first] });
  assert.throws(() => foreign.compile(), /does not belong/);
  const unknown = new FrameGraph();
  unknown.addPass({ name: 'unknown', dependsOn: [99] });
  assert.throws(() => unknown.compile(), /does not exist/);
});
/** Supplemental: unchanged preparation returns the identical compiled object; structural changes rebuild once. */
test('retains one compiled plan until actual graph structure changes', () => {
  const graph = new FrameGraph();
  graph.addPass({ name: 'existing' });
  const plan = graph.compile();
  for (let frame = 0; frame < 240; frame++) {
    assert.equal(graph.compile(), plan);
  }
  graph.addPass({ name: 'new' });
  const changed = graph.compile();
  assert.notEqual(changed, plan);
  assert.equal(plan.passes.length, 1);
  assert.equal(changed.passes.length, 2);
  assert.equal(graph.compile(), changed);
});
/** Supplemental: capture creation input arrays and expose only immutable plan/access/lifetime data. */
test('captures and freezes logical declarations without a GPU or executor', () => {
  const graph = new FrameGraph();
  const resource = graph.addResource({ id: 'r', resourceType: 'texture', lifetime: 'imported' });
  const reads = [resource];
  const pass = graph.addPass({ name: 'use', reads });
  const plan = graph.compile();
  reads.length = 0;
  for (const object of [
    resource,
    pass,
    pass.reads,
    pass.reads[0]!,
    pass.writes,
    pass.dependsOn,
    plan,
    plan.passes,
    plan.dependencies,
    plan.resourceLifetimes,
    plan.getResourceLifetime(resource)!,
  ]) {
    assert.ok(Object.isFrozen(object));
  }
  assert.equal(pass.reads.length, 1);
  assert.equal('execute' in pass, false);
  assert.equal('encoder' in plan, false);
  assert.equal('submissionToken' in plan, false);
  assert.equal(plan.getResourceLifetime('absent'), undefined);
});
/** Supplemental: unused declarations retain the original -1 lifetime and duplicate ids fail at registration. */
test('retains unused logical resource identity and rejects duplicate ids', () => {
  const graph = new FrameGraph();
  const resource = graph.addResource({ id: 'unused', resourceType: 'texture' });
  assert.equal(graph.getResource('unused'), resource);
  assert.throws(() => graph.addResource({ id: 'unused', resourceType: 'buffer' }), /already registered/);
  const lifetime = graph.compile().getResourceLifetime(resource)!;
  assert.equal(lifetime.firstPassIndex, -1);
  assert.equal(lifetime.lastPassIndex, -1);
  assert.equal(lifetime.usageCount, 0);
  assert.equal(graph.compile().passes.length, 0);
});
/** Supplemental: declared logical attachments must name registered texture resources, never buffers. */
test('rejects buffer attachments and self dependencies during preparation', () => {
  const buffer = new FrameGraph();
  const resource = buffer.addResource({ id: 'b', resourceType: 'buffer' });
  buffer.addPass({ name: 'invalid-color', attachments: { colors: [{ resource }] } });
  assert.throws(() => buffer.compile(), /must be a texture/);
  const self = new FrameGraph();
  self.addPass({ name: 'self', dependsOn: ['self'] });
  assert.throws(() => self.compile(), /cannot depend on itself/);
});
