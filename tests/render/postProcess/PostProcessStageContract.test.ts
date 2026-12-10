import assert from 'node:assert/strict';
import { it } from 'node:test';
import { PostProcessStageContract } from '../../../src/render/features/postProcess/PostProcessStageContract.js';
import type { PostProcessStageOptions } from '../../../src/render/features/postProcess/PostProcessStageContract.js';
import { PostProcessPipeline } from '../../../src/render/features/postProcess/PostProcessPipeline.js';
import { PostProcessOwner, postColor, postStage } from './postProcessFixtures.js';

const display = {
  name: 'display',
  phase: 'display-output',
  colorInput: 'a',
  colorOutput: 'b',
  inputDomain: 'scene-linear',
  outputDomain: 'srgb-encoded',
  inputResolution: 'internal',
  outputResolution: 'output',
} as const;
/** Actual plugin/preparation boundary must capture immutable dependency arrays and reject illegal conversion roles. */
it('captures immutable stage arrays and admits only explicit color conversions', () => {
  const reads = ['a', 'depth'];
  const writes = ['b'];
  const contract = new PostProcessStageContract({ ...display, reads, writes });
  reads.push('late');
  writes.push('later');
  assert.deepEqual(contract.reads, ['a', 'depth']);
  assert.deepEqual(contract.writes, ['b']);
  for (const item of [contract, contract.reads, contract.writes]) {
    assert.ok(Object.isFrozen(item));
  }
  for (const patch of [
    { phase: 'unknown' },
    { name: '' },
    { inputDomain: 'unknown' },
    { outputResolution: 'unknown' },
    { history: true },
    { outputResolution: 'internal' },
    { reads: ['a', 'b'] },
    { writes: ['wrong'] },
    { phase: 'output-encode' },
    { phase: 'display', inputDomain: 'scene-linear' },
  ]) {
    assert.throws(() => new PostProcessStageContract({ ...display, ...patch } as PostProcessStageOptions));
  }
  assert.equal(
    new PostProcessStageContract({ ...display, phase: 'display-transform', outputDomain: 'display-linear' })
      .phase,
    'display-transform'
  );
  assert.equal(
    new PostProcessStageContract({ ...display, phase: 'output-encode', inputDomain: 'display-linear' }).phase,
    'output-encode'
  );
});
/** Two actual display conversions, reversed phases or missing final encoding must fail before native target creation. */
it('rejects duplicate conversion owners and out-of-order or incomplete plans before allocation', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const a = postColor('a', 'scene-linear', 'imported');
  const b = postColor('b', 'display-linear', 'transient');
  const c = postColor('c', 'scene-linear', 'transient');
  const d = postColor('d', 'display-linear', 'transient');
  const out = postColor('out', 'srgb-encoded', 'presentation');
  const first = postStage('display-transform', a, b);
  const second = postStage('display-transform', c, d);
  const output = postStage('output-encode', b, out);
  assert.throws(
    () => pipeline.preparePlan({ resources: [a, b, c, d, out], stages: [first, second, output] }),
    /Only one/
  );
  assert.throws(() => pipeline.preparePlan({ resources: [a, b, out], stages: [output, first] }), /ordered/);
  assert.throws(() => pipeline.preparePlan({ resources: [a, b], stages: [first] }), /must end/);
  assert.equal(owner.created.length, 0);
  pipeline.destroy();
});
/** Frozen time/history configuration cannot bypass the explicit original submit-settlement participant. */
it('requires a real history callback and rejects more than one temporal owner', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const a = postColor('a', 'scene-linear', 'imported', 'internal');
  const b = postColor('b', 'scene-linear', 'transient');
  const c = postColor('c', 'scene-linear', 'transient', 'internal');
  const d = postColor('d', 'scene-linear', 'transient');
  const out = postColor('out', 'srgb-encoded', 'presentation');
  const first = postStage('temporal', a, b, { history: true });
  const second = postStage('temporal', c, d, { history: true });
  const output = postStage('display-output', d, out);
  assert.throws(
    () => pipeline.preparePlan({ resources: [a, b, c, d, out], stages: [first, second, output] }),
    /Only one/
  );
  assert.throws(
    () => pipeline.preparePlan({ resources: [a, b], stages: [{ contract: first.contract, encode() {} }] }),
    /settlement/
  );
  assert.equal(owner.created.length, 0);
  pipeline.destroy();
});
/** End-of-frame error handling must release actual borrowed references before propagating an observer failure. */
it('clears borrowed context after actual settlement failure and preserves the prepared callback', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const a = postColor('a', 'scene-linear', 'imported', 'internal');
  const b = postColor('b', 'scene-linear', 'transient');
  const out = postColor('out', 'srgb-encoded', 'presentation');
  const taa = postStage('temporal', a, b, { history: true });
  let calls = 0;
  taa.settleFrame = () => {
    calls++;
    throw new Error('observer failure');
  };
  const plan = pipeline.preparePlan({
    resources: [a, b, out],
    stages: [taa, postStage('display-output', b, out)],
  });
  const encoder = {} as GPUCommandEncoder;
  const depth = {} as GPUTextureView;
  taa.settleFrame = () => {
    throw new Error('changed callback must not execute');
  };
  pipeline.beginFrame(plan, encoder, depth);
  pipeline.encode();
  const frame = taa.frames[0]!;
  assert.equal(frame.targets, plan.targets);
  assert.equal(frame.depth, depth);
  assert.throws(() => pipeline.endFrame(true), /observer failure/);
  assert.equal(calls, 1);
  assert.equal(frame.targets, undefined);
  assert.equal(frame.depth, undefined);
  pipeline.releasePlan(plan);
  pipeline.destroy();
  assert.equal(owner.released.length, 1);
});
/** Scratch must not alias unequal dimensions or formats; unused declarations and imported buffers allocate nothing. */
it('keeps unequal transient extents separate', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const a = postColor('a', 'scene-linear', 'imported');
  const b = postColor('b', 'scene-linear', 'transient');
  const c = postColor('c', 'scene-linear', 'transient');
  const d = { ...postColor('d', 'scene-linear', 'transient'), descriptor: { ...b.descriptor, width: 8 } };
  const out = postColor('out', 'srgb-encoded', 'presentation');
  const plan = pipeline.preparePlan({
    resources: [a, b, c, d, out],
    stages: [
      postStage('hdr-before-temporal', a, b),
      postStage('hdr-before-temporal', b, c),
      postStage('hdr-before-temporal', c, d),
      postStage('display-output', d, out),
    ],
  });
  assert.equal(plan.targets.textureCount, 3);
  assert.notEqual(plan.targets.get('b'), plan.targets.get('d'));
  pipeline.destroy();
  assert.equal(owner.released.length, 3);
});

/** The actual fused plan must keep linear history separate from encoded presentation and settle once from submission. */
it('settles explicit temporal/display MRT histories without allocating scratch or accepting encoded history', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const input = postColor('input', 'scene-linear', 'imported', 'internal');
  const color = postColor('color', 'scene-linear', 'history');
  const depth = postColor('depth', 'scene-linear', 'history', 'internal');
  const out = postColor('out', 'display-encoded', 'presentation');
  const stage = postStage('temporal-display-output', input, out, {
    history: true,
    reads: ['input'],
    writes: ['color', 'depth', 'out'],
  });
  const resources = [input, color, depth, out];
  const plan = pipeline.preparePlan({ resources, stages: [stage] });
  pipeline.beginFrame(plan, {} as GPUCommandEncoder);
  pipeline.encode();
  assert.deepEqual(stage.settlements, []);
  pipeline.endFrame(false);
  pipeline.beginFrame(plan, {} as GPUCommandEncoder);
  pipeline.encode();
  pipeline.endFrame(true);
  assert.deepEqual(stage.settlements, [false, true]);
  assert.equal(owner.created.length, 0);
  assert.throws(
    () => pipeline.preparePlan({ resources, stages: [{ contract: stage.contract, encode() {} }] }),
    /settlement/
  );
  assert.throws(
    () =>
      pipeline.preparePlan({
        resources: [input, { ...color, lifetime: 'transient' }, depth, out],
        stages: [stage],
      }),
    /linear history/
  );
  assert.throws(
    () =>
      pipeline.preparePlan({
        resources: [
          input,
          { ...color, descriptor: { ...color.descriptor, domain: 'display-encoded' } },
          depth,
          out,
        ],
        stages: [stage],
      }),
    /linear history/
  );
  assert.throws(
    () => new PostProcessStageContract({ ...stage.contract, history: false }),
    /settled linear histories/
  );
  assert.throws(
    () => new PostProcessStageContract({ ...stage.contract, writes: ['out'] }),
    /settled linear histories/
  );
  pipeline.releasePlan(plan);
  pipeline.destroy();
});
