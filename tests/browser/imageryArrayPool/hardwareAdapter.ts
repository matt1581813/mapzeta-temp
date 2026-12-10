import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { ImageryTextureArrayPool } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import { TextureMipmapGenerator } from '../../../src/render/gpu/textures/TextureMipmapGenerator.js';

/**
 * Construct real Backend/pool/mipmap owners for the adapted original hardware bodies.
 * @returns Actual device owners, caller-owned source-texture list, native error list/listener and one source-creation port.
 * @throws Error for missing/anonymous/software adapters or native creation failure. No residency or sampling algorithm is implemented here.
 */
export async function createHardwareOwners() {
  const backend = await WebGPUBackend.create(
    new OffscreenCanvas(4, 4),
    { width: 4, height: 4, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  const info = backend.adapterInfo;
  const description = `${info.vendor} ${info.architecture} ${info.device} ${info.description}`;
  if (description.trim().length === 0 || /swiftshader|software|warp/i.test(description)) {
    backend.destroy();
    throw new Error('Array hardware gate requires an identifiable native adapter: ' + description);
  }
  (self as unknown as { hardwareAdapterInfos: unknown[] }).hardwareAdapterInfos.push({
    vendor: info.vendor,
    architecture: info.architecture,
    device: info.device,
    description: info.description,
  });
  const pool = new ImageryTextureArrayPool({ backend });
  const generator = new TextureMipmapGenerator(backend);
  const textures: GPUTexture[] = [];
  const errors: string[] = [];
  /** Native uncaptured-error observation only; no product execution is replaced. */
  const receive = (event: Event): void => {
    errors.push((event as GPUUncapturedErrorEvent).error.message);
  };
  backend.device.addEventListener('uncapturederror', receive);
  return {
    backend,
    pool,
    generator,
    textures,
    errors,
    receive,
    /** Capture a real caller-owned source; optional pixels are written through the actual queue. */
    owner(name: string, size: number, filter: GPUFilterMode, pixels?: Uint8Array, mipLevelCount = 1) {
      const texture = backend.createTextureResource({
        label: `array source ${name}`,
        size: { width: size, height: size, depthOrArrayLayers: 1 },
        mipLevelCount,
        format: 'rgba8unorm',
        usage:
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      textures.push(texture);
      if (pixels !== undefined) {
        backend.device.queue.writeTexture(
          { texture },
          pixels as Uint8Array<ArrayBuffer>,
          { bytesPerRow: size * 4 },
          { width: size, height: size }
        );
      }
      return {
        texture,
        source: pool.registerSource({
          texture,
          sampler: {
            minFilter: filter,
            magFilter: filter,
            addressModeU: 'clamp-to-edge',
            addressModeV: 'clamp-to-edge',
          },
        }),
      };
    },
  };
}
