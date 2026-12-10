import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  getImageryBatchLayout,
  specializeImageryFragment,
} from '../../../src/render/globe/imagery/ImageryBatchLayout.js';

const original = readFileSync(
  'artifacts/migration/imageryMaterialCapacity/reference/GlobeSurfaceWebGPUProgram.js',
  'utf8'
);
const start = original.indexOf('function _textureArrayCapacity(context, count) {');
assert.ok(start >= 0);
const end = original.indexOf('\n}', start) + 2;
const legacy = runInNewContext('(' + original.slice(start, end) + ')') as (
  context: { maximumGlobeImageryBatchTextures: number },
  count: number
) => number;

/** Execute the frozen original rule rather than copying its capacity algorithm into a test oracle. */
test('material capacities match the accepted original rule and retain fixed layout identities', () => {
  for (let count = 1; count <= 256; count++) {
    const layout = getImageryBatchLayout(count);
    assert.equal(layout.capacity, legacy({ maximumGlobeImageryBatchTextures: 256 }, count));
    assert.equal(getImageryBatchLayout(count), layout);
  }
  assert.deepEqual(
    [1, 2, 3, 4, 5, 8, 9, 16, 17, 32, 33, 64, 65, 128, 129, 256].map(
      (count) => getImageryBatchLayout(count).capacity
    ),
    [2, 2, 4, 4, 8, 8, 16, 16, 32, 32, 64, 64, 128, 128, 256, 256]
  );
});

/** Literal ABI examples include every power-of-two boundary and all original vec4 fields. */
test('material offsets and size agree with native uniform array layout', () => {
  assert.deepEqual(getImageryBatchLayout(2), {
    capacity: 2,
    rectangleOffset: 32,
    parameterOffset: 64,
    headerOffset: 96,
    byteLength: 128,
  });
  assert.deepEqual(getImageryBatchLayout(3), {
    capacity: 4,
    rectangleOffset: 64,
    parameterOffset: 128,
    headerOffset: 192,
    byteLength: 224,
  });
  assert.deepEqual(getImageryBatchLayout(5), {
    capacity: 8,
    rectangleOffset: 128,
    parameterOffset: 256,
    headerOffset: 384,
    byteLength: 416,
  });
  assert.deepEqual(getImageryBatchLayout(256), {
    capacity: 256,
    rectangleOffset: 4096,
    parameterOffset: 8192,
    headerOffset: 12288,
    byteLength: 12320,
  });
  assert.ok(Object.isFrozen(getImageryBatchLayout(3)));
});

/** Shader specialization changes exactly three declarations and the one capacity bound; original color math stays byte-identical. */
test('all original color fragments specialize only capacity and preserve the original256 source', () => {
  for (const name of [
    'imagerySurfaceFragment',
    'imagerySurfaceHdrFragment',
    'imagerySurfaceUnrealFragment',
    'imagerySurfacePhysicalFragment',
  ]) {
    const source = readFileSync('src/render/globe/imagery/shaders/' + name + '.wgsl', 'utf8');
    assert.equal(specializeImageryFragment(source, getImageryBatchLayout(256)), source);
    const candidate = specializeImageryFragment(source, getImageryBatchLayout(3));
    assert.equal(candidate.split('array<vec4f,4>').length - 1, 3);
    assert.equal(candidate.split('4u);').length - 1, 1);
    assert.equal(
      candidate.replaceAll('array<vec4f,4>', 'array<vec4f,256>').replace('4u);', '256u);'),
      source
    );
  }
});
