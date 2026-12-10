import assert from 'node:assert/strict';
import { it } from 'node:test';
import { FrameGraph } from '../../../src/render/pipeline/frameGraph/FrameGraph.js';
import { PostProcessTargetSet } from '../../../src/render/features/postProcess/PostProcessTargetSet.js';
import { PostProcessOwner, postColor } from './postProcessFixtures.js';

/**
 * @private Original four-pass lifetime graph: a/c disjoint, b overlaps each; input/history remain external.
 */
function _plan() {
  const resources = [
    postColor('input', 'scene-linear', 'imported'),
    postColor('a', 'scene-linear', 'transient'),
    postColor('b', 'scene-linear', 'transient'),
    postColor('c', 'scene-linear', 'transient'),
    postColor('history', 'scene-linear', 'history'),
    postColor('out', 'srgb-encoded', 'presentation'),
  ];
  const graph = new FrameGraph();
  for (const resource of resources) {
    graph.addResource(resource);
  }
  graph.addPass({ name: 'a', reads: ['input'], writes: ['a'] });
  graph.addPass({ name: 'b', reads: ['a'], writes: ['b'] });
  graph.addPass({ name: 'c', reads: ['b'], writes: ['c'] });
  graph.addPass({ name: 'out', reads: ['c', 'history'], writes: ['out'] });
  return { plan: graph.compile(), resources: new Map(resources.map((resource) => [resource.id, resource])) };
}
/** Original target1: strict last<first prevents a pass from sampling/writing one physical texture. */
it('reuses matching storage only beyond the last consumer, never history or imports', () => {
  const owner = new PostProcessOwner();
  const graph = _plan();
  const targets = new PostProcessTargetSet(owner, graph.plan, graph.resources);
  assert.equal(targets.textureCount, 2);
  assert.equal(targets.byteLength, 2 * 16 * 8 * 8);
  assert.equal(targets.get('a'), targets.get('c'));
  assert.notEqual(targets.get('b'), targets.get('a'));
  assert.equal(targets.get('history'), undefined);
  assert.equal(targets.get('input'), undefined);
  targets.destroy();
  targets.destroy();
  assert.equal(owner.released.length, 2);
});
/** Original target2: genuine creation failure releases the partial new set and leaves external owners untouched. */
it('releases partially allocated scratch while preserving external resources', () => {
  const owner = new PostProcessOwner();
  const graph = _plan();
  owner.failAt = 1;
  assert.throws(() => new PostProcessTargetSet(owner, graph.plan, graph.resources), /allocation/);
  assert.equal(owner.released.length, 1);
});
