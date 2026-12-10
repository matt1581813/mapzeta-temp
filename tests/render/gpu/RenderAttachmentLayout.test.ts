import assert from 'node:assert/strict';
import test from 'node:test';
import { RenderAttachmentLayout } from '../../../src/render/gpu/RenderAttachmentLayout.js';

const formats: GPUTextureFormat[] = [
  'rgba8unorm-srgb',
  'rg16float',
  'rgba8unorm',
  'rgba16float',
  'rg16float',
];
const limits = { maxColorAttachments: 8, maxColorAttachmentBytesPerSample: 32 };

/** Original layout cost includes WebGPU's render-target cost, which differs from texture storage size. */
test('fits five mandatory outputs in the Core 32-byte budget', () => {
  const layout = new RenderAttachmentLayout(formats, limits);
  assert.equal(layout.bytesPerSample, 32);
  assert.deepEqual(layout.colorFormats, formats);
  assert.notEqual(layout.colorFormats, formats);
  assert.equal(Object.isFrozen(layout.colorFormats), true);
  assert.equal(Object.isFrozen(layout), true);
});
/** Original fifth motion output leaves no budget for an extra reactive attachment. */
test('rejects an extra reactive mask even when attachment count fits', () => {
  assert.throws(() => new RenderAttachmentLayout([...formats, 'rg8unorm'], limits), /34 bytes/);
});
/** Original count gate is independent of byte capacity. */
test('separates attachment count from byte budget', () => {
  assert.throws(() => new RenderAttachmentLayout(formats, { ...limits, maxColorAttachments: 4 }), /count/);
  assert.equal(
    new RenderAttachmentLayout(formats.slice(0, 4), { ...limits, maxColorAttachments: 4 }).bytesPerSample,
    28
  );
});
/** Original format ordering affects component alignment and layout identity. */
test('accounts for ordered component alignment and distinct layouts', () => {
  const a = new RenderAttachmentLayout(['r8unorm', 'rg16float'], limits);
  const b = new RenderAttachmentLayout(['rg16float', 'r8unorm'], limits);
  assert.equal(a.bytesPerSample, 6);
  assert.equal(b.bytesPerSample, 5);
  assert.notEqual(a.key, b.key);
});
/** Original constructor uses actual granted limits and a finite supported render-format table. */
test('requires actual granted limits and known renderable formats', () => {
  assert.throws(() => new RenderAttachmentLayout(formats, {} as typeof limits));
  assert.throws(() => new RenderAttachmentLayout(['made-up' as GPUTextureFormat], limits), /Unsupported/);
});
