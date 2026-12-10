import assert from 'node:assert/strict';
import { it } from 'node:test';
import { PostProcessPipeline } from '../../../src/render/features/postProcess/PostProcessPipeline.js';
import { PostProcessStageContract } from '../../../src/render/features/postProcess/PostProcessStageContract.js';
import { PostProcessOwner, postColor, postStage } from './postProcessFixtures.js';

const encoder = {} as GPUCommandEncoder;
/** Original1: unchanged direct/off owns no targets, plan, submit or native command. */
it('keeps the direct/off path target-free and does not submit', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  for (let index = 0; index < 12; index++) {
    pipeline.beginFrame(undefined, encoder);
    pipeline.encode();
    pipeline.endFrame(true);
  }
  assert.equal(owner.created.length, 0);
  assert.equal(pipeline.planBuildCount, 0);
  pipeline.destroy();
});
/** Original2: prepare once, retain scratch and the exact frame context, no per-frame graph diagnostics. */
it('prepares one graph and reuses targets/frame context across stable frames', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const input = postColor('scene', 'scene-linear', 'imported');
  const intermediate = postColor('display', 'display-linear', 'transient');
  const output = postColor('present', 'srgb-encoded', 'presentation');
  const transform = postStage('display-transform', input, intermediate);
  const plan = pipeline.preparePlan({
    resources: [input, intermediate, output],
    stages: [transform, postStage('output-encode', intermediate, output)],
  });
  for (let index = 0; index < 10; index++) {
    pipeline.beginFrame(plan, encoder);
    pipeline.encode();
    pipeline.endFrame(true);
  }
  assert.equal(pipeline.planBuildCount, 1);
  assert.equal(owner.created.length, 1);
  assert.equal(transform.frames.length, 10);
  assert.ok(transform.frames.every((frame) => frame === transform.frames[0]));
  assert.equal('lastExecution' in plan.graph, false);
  pipeline.releasePlan(plan);
  assert.equal(owner.released.length, 1);
  pipeline.destroy();
});
/** Original3: encode alone never commits history, including a captured frame that did not execute. */
it('settles temporal history from the accepted submit, never from encode alone', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const input = postColor('scene', 'scene-linear', 'imported', 'internal');
  const resolved = postColor('resolved', 'scene-linear', 'transient');
  const display = postColor('display', 'display-linear', 'transient');
  const out = postColor('present', 'srgb-encoded', 'presentation');
  const taa = postStage('temporal', input, resolved, { history: true });
  const plan = pipeline.preparePlan({
    resources: [input, resolved, display, out],
    stages: [
      taa,
      postStage('display-transform', resolved, display),
      postStage('output-encode', display, out),
    ],
  });
  pipeline.beginFrame(plan, encoder);
  pipeline.encode();
  assert.deepEqual(taa.settlements, []);
  pipeline.endFrame(false);
  assert.deepEqual(taa.settlements, [false]);
  pipeline.beginFrame(plan, encoder);
  pipeline.encode();
  pipeline.endFrame(true);
  assert.deepEqual(taa.settlements, [false, true]);
  pipeline.beginFrame(plan, encoder);
  pipeline.endFrame(true);
  assert.deepEqual(taa.settlements, [false, true, false]);
  pipeline.destroy();
});
/** Original4: a captured plan stays live through actual settlement and cannot encode twice. */
it('does not release a captured plan or encode it twice', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const a = postColor('a', 'environment-layers', 'imported', 'internal');
  const b = postColor('b', 'srgb-encoded', 'presentation');
  const stage = postStage('legacy-display', a, b);
  const plan = pipeline.preparePlan({ resources: [a, b], stages: [stage] });
  pipeline.beginFrame(plan, encoder);
  assert.throws(() => pipeline.releasePlan(plan), /active/);
  pipeline.encode();
  assert.throws(() => pipeline.encode(), /already encoded/);
  pipeline.endFrame(false);
  pipeline.releasePlan(plan);
  assert.throws(() => pipeline.beginFrame(plan, encoder), /lifecycle/);
  pipeline.destroy();
});
/** Original5: domain and fused compatibility mistakes fail before any allocation. */
it('rejects insertion into the still-fused environment display and mismatched domains', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const a = postColor('a', 'environment-layers', 'imported', 'internal');
  const b = postColor('b', 'srgb-encoded', 'presentation');
  const stage = postStage('legacy-display', a, b);
  assert.throws(() => pipeline.preparePlan({ resources: [a, b], stages: [stage, stage] }), /Split fused/);
  const wrong = postColor('a', 'scene-linear', 'imported', 'internal');
  assert.throws(() => pipeline.preparePlan({ resources: [wrong, b], stages: [stage] }), /domain/);
  assert.equal(owner.created.length, 0);
  pipeline.destroy();
});
/** Original6: retain the exact temporal, distinct resource and scene/display conversion requirements. */
it('rejects illegal color conversion and temporal contracts at preparation', () => {
  const source = {
    name: 'x',
    phase: 'temporal',
    colorInput: 'a',
    colorOutput: 'b',
    inputDomain: 'scene-linear',
    outputDomain: 'scene-linear',
    inputResolution: 'internal',
    outputResolution: 'output',
  } as const;
  assert.throws(() => new PostProcessStageContract(source), /history/);
  assert.throws(
    () => new PostProcessStageContract({ ...source, history: true, colorOutput: 'a' }),
    /distinct/
  );
  assert.throws(
    () =>
      new PostProcessStageContract({ ...source, phase: 'display-transform', outputDomain: 'srgb-encoded' }),
    /display-linear/
  );
  assert.throws(
    () => new PostProcessStageContract({ ...source, phase: 'scene-composite', outputDomain: 'srgb-encoded' }),
    /scene-linear/
  );
});
/** Original7: failed scratch preparation does not retire an older complete plan. */
it('preserves earlier complete plans when a new scratch allocation fails', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const a = postColor('a', 'environment-layers', 'imported', 'internal');
  const b = postColor('b', 'srgb-encoded', 'presentation');
  const stage = postStage('legacy-display', a, b);
  const old = pipeline.preparePlan({ resources: [a, b], stages: [stage] });
  const c = postColor('c', 'scene-linear', 'imported');
  const d = postColor('d', 'display-linear', 'transient');
  owner.failAt = 0;
  assert.throws(
    () =>
      pipeline.preparePlan({
        resources: [c, d, b],
        stages: [postStage('display-transform', c, d), postStage('output-encode', d, b)],
      }),
    /allocation/
  );
  pipeline.beginFrame(old, encoder);
  pipeline.encode();
  pipeline.endFrame(true);
  assert.equal(stage.frames.length, 1);
  pipeline.destroy();
});
