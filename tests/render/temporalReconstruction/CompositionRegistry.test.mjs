import test from 'node:test';
import assert from 'node:assert/strict';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.ts';
import { HdrDisplayConsumer } from '../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.ts';
import { runCompositionControls } from '../../browser/cloudTemporal/viewerTemporal/CompositionControls.mjs';

globalThis.GPUTextureUsage = { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 };
globalThis.GPUBufferUsage = { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, UNIFORM: 64, STORAGE: 128 };
globalThis.GPUShaderStage = { FRAGMENT: 2 };

/** Only GPUDevice/context native operations are replaced. Backend, registry, caches and uniform ownership are real. */
function createBackend(format = 'rgba8unorm') {
  const native = { groups: [], textures: [], buffers: [] };
  let backend;
  const device = {
    features: new Set(),
    limits: { maxTextureDimension2D: 8192, minUniformBufferOffsetAlignment: 256, minStorageBufferOffsetAlignment: 256, maxBufferSize: 1 << 26, maxUniformBufferBindingSize: 65536, maxBindGroups: 4, maxBindingsPerBindGroup: 1000, maxUniformBuffersPerShaderStage: 12, maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16, maxStorageBuffersPerShaderStage: 8, maxStorageTexturesPerShaderStage: 4, maxColorAttachments: 8, maxColorAttachmentBytesPerSample: 32, maxDynamicUniformBuffersPerPipelineLayout: 8, maxDynamicStorageBuffersPerPipelineLayout: 4 },
    createTexture(descriptor) {
      const item = { descriptor, retired: false, createView() { return { texture: item }; }, destroy() { item.retired = true; } };
      native.textures.push(item);
      return item;
    },
    createBuffer(descriptor) {
      const item = { size: descriptor.size, usage: descriptor.usage, bytes: new ArrayBuffer(descriptor.size), retired: false, getMappedRange() { return item.bytes; }, unmap() {}, destroy() { item.retired = true; } };
      native.buffers.push(item);
      return item;
    },
    createShaderModule() { return { async getCompilationInfo() { return { messages: [] }; } }; },
    async createRenderPipelineAsync() { return {}; },
    createBindGroupLayout() { return {}; }, createPipelineLayout() { return {}; },
    createBindGroup(descriptor) {
      for (const entry of descriptor.entries) {
        const resource = entry.resource.buffer ?? entry.resource;
        assert.equal(backend.resources.resolve(backend.resources.get(resource)).live, true);
      }
      native.groups.push(descriptor);
      return {};
    },
    pushErrorScope() {}, async popErrorScope() { return null; },
    createCommandEncoder() { return { beginRenderPass() { return { end() {} }; } }; },
    queue: { writeBuffer() {}, writeTexture() {} }, destroy() {},
  };
  backend = new WebGPUBackend(device, { unconfigure() {} }, { width: 2, height: 2 }, format, { r: 0, g: 0, b: 0, a: 1 }, { vendor: 'test-native-seam' }, {});
  return { backend, native };
}

test('actual numerical fixture prepares through real registry/caches and retires every owned parent before its first capture', async () => {
  for (const format of ['rgba8unorm', 'bgra8unorm']) {
  const { backend, native } = createBackend(format);
  const stopped = new Error('CPU stops at the native execution boundary');
  await assert.rejects(runCompositionControls(backend, async () => {
    assert.ok(native.groups.length >= 6);
    assert.ok(backend.resources.textureCount > 6);
    assert.equal(native.textures.find(item => item.descriptor.label === 'Actual encoded display').descriptor.format, format);
    for (const item of native.textures.filter(item => !item.retired)) {
      assert.ok(item.descriptor.usage & GPUTextureUsage.COPY_SRC);
    }
    throw stopped;
  }), error => error === stopped);
  assert.equal(backend.textureCount, 0);
  assert.equal(backend.bufferCount, 0);
  assert.equal(backend.resources.textureCount, 0);
  assert.equal(backend.resources.resourceCount, 0);
  assert.ok(native.textures.every(item => item.retired));
  assert.ok(native.buffers.every(item => item.retired));
  backend.destroy();
  }
});

test('the actual display/cache rejects a foreign view and a retired owned view', async () => {
  const { backend } = createBackend();
  const foreign = new HdrDisplayConsumer(backend, { view: {} });
  await assert.rejects(foreign.prepare(), /retired or foreign/);
  foreign.destroy();
  const parent = backend.createTextureResource({ size: [2, 2], format: 'rgba32float', usage: 4 | 16 });
  const view = backend.createTextureView(parent);
  const reference = backend.resources.resolve(backend.resources.get(view));
  assert.equal(reference.live, true);
  backend.releaseTextureResource(parent);
  assert.equal(reference.live, false);
  assert.throws(() => backend.resources.resolve(reference), /retired or foreign/);
  const retired = new HdrDisplayConsumer(backend, { view });
  await assert.rejects(retired.prepare(), /retired or foreign/);
  retired.destroy();
  assert.equal(backend.resources.resourceCount, 0);
  backend.destroy();
});
