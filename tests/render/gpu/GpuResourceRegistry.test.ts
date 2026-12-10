import assert from 'node:assert/strict';
import test from 'node:test';
import { GpuResourceRegistry } from '../../../src/render/gpu/GpuResourceRegistry.js';

/** Only opaque native GPU identities are substituted; metadata, ownership and retirement are the real implementation. */
function _buffer(): GPUBuffer {
  return {} as GPUBuffer;
}
/** Native texture parent identity used by the actual product view registry. */
function _texture(): GPUTexture {
  return {} as GPUTexture;
}
/** Native child identity, deliberately different even for equivalent descriptors. */
function _view(): GPUTextureView {
  return {} as GPUTextureView;
}
/** Native sampler identity; there is no native destroy method to simulate. */
function _sampler(): GPUSampler {
  return {} as GPUSampler;
}

/** Resource identity replaces caller string IDs and is stable without rebuilding a CPU snapshot for repeated preparation. */
test('returns one stable buffer reference with captured capacity and usage', () => {
  const registry = new GpuResourceRegistry(7);
  const buffer = _buffer();
  const reference = registry.registerBuffer(buffer, 256, 64);
  assert.equal(registry.get(buffer), reference);
  assert.equal(registry.get(buffer), reference);
  assert.equal(registry.resolve(reference), reference);
  assert.equal(reference.resource, buffer);
  assert.equal(reference.byteLength, 256);
  assert.equal(reference.usage, 64);
  assert.equal(reference.deviceGeneration, 7);
  assert.equal(Object.isFrozen(reference), true);
});
/** Equivalent native resource objects still have distinct identities; resource replacement must never hit an old binding. */
test('assigns different identities to replacement native resources', () => {
  const registry = new GpuResourceRegistry(7);
  const first = registry.registerBuffer(_buffer(), 256, 64);
  const second = registry.registerBuffer(_buffer(), 256, 64);
  assert.notEqual(first.id, second.id);
  assert.notEqual(first, second);
});
/** Original binding-cache missing/mismatched resource assertions now use factory-owned opaque records instead of mutable registry dictionaries. */
test('rejects copied, missing and foreign resource identities', () => {
  const registry = new GpuResourceRegistry(7);
  const other = new GpuResourceRegistry(7);
  const reference = other.registerBuffer(_buffer(), 256, 64);
  assert.throws(() => registry.resolve(reference), /retired or foreign/);
  assert.throws(() => other.resolve({ ...reference }), /retired or foreign/);
  assert.throws(() => registry.resolve({}), /retired or foreign/);
  assert.equal(registry.get(_buffer()), undefined);
});
/** Original stale-resource assertions must remain effective even when the caller retains the original frozen capture. */
test('retiring a buffer clears its native field and rejects an old reference', () => {
  const registry = new GpuResourceRegistry(7);
  const buffer = _buffer();
  const reference = registry.registerBuffer(buffer, 256, 64);
  registry.retireResource(buffer);
  assert.equal(reference.live, false);
  assert.equal(reference.resource, undefined);
  assert.equal(registry.get(buffer), undefined);
  assert.throws(() => registry.resolve(reference), /retired or foreign/);
  assert.equal(registry.resourceCount, 0);
});
/** Original view identity assertions distinguish two native views of one parent, without creating a new registry owner. */
test('tracks distinct views under one registered native texture', () => {
  const registry = new GpuResourceRegistry(7);
  const texture = _texture();
  const a = _view();
  const b = _view();
  registry.registerTexture(texture);
  const first = registry.registerTextureView(texture, a);
  const second = registry.registerTextureView(texture, b);
  assert.notEqual(first.id, second.id);
  assert.equal(registry.get(a), first);
  assert.equal(registry.get(b), second);
  assert.equal(registry.textureCount, 1);
  assert.equal(registry.resourceCount, 2);
});
/** Retiring a parent invalidates every corresponding view and leaves other live parents/views untouched. */
test('retires all views of exactly the released parent', () => {
  const registry = new GpuResourceRegistry(7);
  const first = _texture();
  const second = _texture();
  registry.registerTexture(first);
  registry.registerTexture(second);
  const a = registry.registerTextureView(first, _view());
  const b = registry.registerTextureView(first, _view());
  const c = registry.registerTextureView(second, _view());
  registry.retireTexture(first);
  for (const view of [a, b]) {
    assert.equal(view.live, false);
    assert.equal(view.resource, undefined);
    assert.throws(() => registry.resolve(view));
  }
  assert.equal(registry.resolve(c), c);
  assert.equal(registry.textureCount, 1);
  assert.equal(registry.resourceCount, 1);
});
/** Native samplers have no destroy operation; logical retirement removes strong ownership without inventing one. */
test('releases sampler identity without invoking a native destroy', () => {
  const registry = new GpuResourceRegistry(7);
  const sampler = _sampler();
  const reference = registry.registerSampler(sampler);
  assert.equal(registry.resolve(reference).kind, 'sampler');
  registry.retireResource(sampler);
  assert.equal(reference.live, false);
  assert.equal(reference.resource, undefined);
  assert.equal(registry.resourceCount, 0);
});
/** Device generations own independent resources; equal opaque numeric IDs cannot grant cross-owner reuse. */
test('isolates references across native device generations', () => {
  const old = new GpuResourceRegistry(7);
  const current = new GpuResourceRegistry(8);
  const reference = old.registerBuffer(_buffer(), 16, 64);
  old.destroy();
  const replacement = current.registerBuffer(_buffer(), 16, 64);
  assert.equal(replacement.deviceGeneration, 8);
  assert.throws(() => current.resolve(reference));
  assert.equal(current.resolve(replacement), replacement);
});
/** Native destruction belongs to Backend transactions; the registry only revokes CPU identity/native references. */
test('destroys registry ownership idempotently without performing native resource destruction', () => {
  let destroys = 0;
  const registry = new GpuResourceRegistry(7);
  const buffer = {
    destroy() {
      destroys++;
    },
  } as unknown as GPUBuffer;
  const texture = _texture();
  registry.registerTexture(texture);
  const references = [
    registry.registerBuffer(buffer, 16, 64),
    registry.registerTextureView(texture, _view()),
    registry.registerSampler(_sampler()),
  ];
  registry.destroy();
  registry.destroy();
  for (const reference of references) {
    assert.equal(reference.resource, undefined);
    assert.equal(reference.live, false);
    assert.throws(() => registry.resolve(reference));
  }
  assert.equal(destroys, 0);
  assert.equal(registry.resourceCount, 0);
  assert.equal(registry.textureCount, 0);
});

/** Backend native cleanup can follow logical device invalidation; metadata retirement cannot prevent actual resources from being released. */
test('permits native owner cleanup after device identity was already revoked', () => {
  const registry = new GpuResourceRegistry(7);
  const buffer = _buffer();
  const sampler = _sampler();
  const texture = _texture();
  registry.registerBuffer(buffer, 16, 64);
  registry.registerSampler(sampler);
  registry.registerTexture(texture);
  registry.registerTextureView(texture, _view());
  registry.destroy();
  assert.doesNotThrow(() => registry.retireResource(buffer));
  assert.doesNotThrow(() => registry.retireResource(sampler));
  assert.doesNotThrow(() => registry.retireTexture(texture));
});
