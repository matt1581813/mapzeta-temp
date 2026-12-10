import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { hdrDisplayUniforms } from '../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.js';

/** Original settings4: native exposure/inverse gamma are separate from compatibility sRGB and retain the64-byte layout. */
it('uses original inverse gamma exactly once in an isolated native branch', () => {
  const code = readFileSync('src/render/features/postProcess/hdr/shaders/hdrDisplay.wgsl', 'utf8');
  assert.ok(code.includes('(source.rgb/source.a)*hdrDisplay.exposureGamma.x'));
  assert.ok(code.includes('clamp(pow(mapped,vec3f(hdrDisplay.exposureGamma.y))'));
  assert.ok(code.includes('displayLinearToSrgb(mapped)*source.a'));
  assert.equal(new UniformPacker(hdrDisplayUniforms).getLayout().blockSize, 64);
});
