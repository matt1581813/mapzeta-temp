import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { TextureMipmapGenerator } from '../../../src/render/gpu/textures/TextureMipmapGenerator.js';

/** Original hardware-spec API spelling only; all resource creation, mip rendering, identity and retirement use actual production owners. */
export async function createHardwareOwners() {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(8, 8),
    { width: 8, height: 8, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const generator = new TextureMipmapGenerator(backend);
  const info = backend.adapterInfo;
  const description = `${info.vendor} ${info.architecture} ${info.device} ${info.description}`;
  if (description.trim().length === 0 || /swiftshader|software|warp/i.test(description)) {
    generator.destroy();
    backend.destroy();
    throw new Error('Mipmap hardware gate requires an identifiable native adapter: ' + description);
  }
  (self as unknown as { hardwareAdapterInfos: unknown[] }).hardwareAdapterInfos.push({
    vendor: info.vendor,
    architecture: info.architecture,
    device: info.device,
    description: info.description,
  });
  // The original helper uses an event port; this adapter observes the actual device event and returns an actual native unsubscriber.
  const audited = Object.assign(backend, {
    uncapturedError: {
      addEventListener(listener: (error: GPUError) => void) {
        const receive = (event: Event): void => {
          listener((event as GPUUncapturedErrorEvent).error);
        };
        backend.device.addEventListener('uncapturederror', receive);
        return () => {
          backend.device.removeEventListener('uncapturederror', receive);
        };
      },
    },
  });
  const system = {
    get deviceGeneration() {
      return backend.deviceGeneration;
    },
    resourceRegistry: {
      get resourceCount() {
        return backend.resources.resourceCount + backend.resources.textureCount;
      },
    },
    bindGroupCache: {
      getStats() {
        const stats = backend.bindGroups.getStats();
        return { ...stats, negativeSize: stats.failedSize };
      },
    },
    textureMipmapGenerator: {
      _views: {
        get size() {
          return backend.textureMipmapViewCount;
        },
      },
      /** Translate the original reference spelling into the actual owned native texture; no texture/filter implementation is present in this adapter. */
      async generate(options: { reference: GPUTexture; signal?: AbortSignal }) {
        const result = await generator.generate({
          texture: options.reference,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        return { ...result, reference: options.reference, deviceGeneration: backend.deviceGeneration };
      },
    },
    /** The original fixture's resource wrapper contains the same actual Backend-native texture in both fields. */
    createTextureResource(options: { descriptor: GPUTextureDescriptor }) {
      const texture = backend.createTextureResource(options.descriptor);
      return { reference: texture, record: { resource: texture } };
    },
    /** Original ownership release delegates to the production retirement path. */
    releaseResource(texture: GPUTexture) {
      backend.releaseTextureResource(texture);
    },
    /** Native textures remain owned by the caller; only generator program/temporary bindings are closed here. */
    destroy() {
      generator.destroy();
    },
  };
  return { backend: audited, system, generator };
}
