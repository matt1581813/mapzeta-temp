import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { hdrCompositeUniforms } from '../../../src/render/features/postProcess/hdr/HdrCompositeConsumer.js';
import { PostProcessPipeline } from '../../../src/render/features/postProcess/PostProcessPipeline.js';
import { PostProcessOwner, postColor, postStage } from './postProcessFixtures.js';

for (const celestial of [false, true]) {
  /** Original HDR separation: composition is scene-linear and never performs tone mapping or display encoding. */
  it('emits only linear HDR for celestial=' + celestial, () => {
    const code = readFileSync(
      'src/render/features/postProcess/hdr/shaders/' +
        (celestial ? 'hdrCelestialComposite.wgsl' : 'hdrSceneComposite.wgsl'),
      'utf8'
    );
    assert.equal(code.includes('displayLinearToSrgb'), false);
    assert.equal(code.includes('let mapped'), false);
    assert.ok(
      code.includes(
        celestial ? 'return vec4f(combined,outputAlpha)' : 'displayParameters.exposure.w<4.5),source.a'
      )
    );
    assert.equal(new UniformPacker(hdrCompositeUniforms).getLayout().blockSize, 16);
  });
}
/** Original HDR separation: one16x8FP32 scratch target lives until actual frame settlement and releases exactly once. */
it('owns exactly one FP32 target and releases it only after frame settlement', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const input = postColor('environment', 'environment-layers', 'imported', 'internal');
  const base = postColor('hdr', 'scene-linear', 'transient', 'internal');
  const hdr = { ...base, descriptor: { ...base.descriptor, format: 'rgba32float' as const } };
  const out = postColor('out', 'srgb-encoded', 'presentation');
  const plan = pipeline.preparePlan({
    resources: [input, hdr, out],
    stages: [postStage('scene-composite', input, hdr), postStage('display-output', hdr, out)],
  });
  assert.equal(plan.targets.textureCount, 1);
  assert.equal(plan.targets.byteLength, 16 * 8 * 16);
  pipeline.beginFrame(plan, {} as GPUCommandEncoder);
  assert.throws(() => pipeline.releasePlan(plan), /active/);
  pipeline.encode();
  pipeline.endFrame(false);
  pipeline.releasePlan(plan);
  assert.equal(owner.released.length, 1);
  pipeline.destroy();
});
/** Original HDR separation: conversion/domain/history errors are preparation failures, before allocating scratch. */
it('rejects wrong domains, histories and duplicate conversions before allocation', () => {
  const owner = new PostProcessOwner();
  const pipeline = new PostProcessPipeline(owner);
  const a = postColor('a', 'scene-linear', 'imported');
  const b = postColor('b', 'srgb-encoded', 'presentation');
  const c = postColor('c', 'display-linear', 'transient');
  assert.throws(() => postStage('display-output', c, b), /scene-linear/);
  assert.throws(() => postStage('display-output', a, b, { history: true }), /history/);
  assert.throws(
    () =>
      pipeline.preparePlan({
        resources: [a, b, c],
        stages: [postStage('display-transform', a, c), postStage('display-output', a, b)],
      }),
    /Only one/
  );
  assert.throws(
    () =>
      pipeline.preparePlan({
        resources: [a, b, c],
        stages: [postStage('display-output', a, b), postStage('output-encode', c, b)],
      }),
    /Only one/
  );
  assert.equal(owner.created.length, 0);
  pipeline.destroy();
});
