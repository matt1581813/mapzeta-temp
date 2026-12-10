import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import '../../../src/render/sceneWorker.js';

let backend: WebGPUBackend;
const createBackend = WebGPUBackend.create;
// Capture the actual existing owner once;no native factory or frame callback is wrapped.
WebGPUBackend.create = async (...args: Parameters<typeof createBackend>) => {
  backend = await createBackend(...args);
  return backend;
};

/** Inspect actual native identity and logical retirement at explicit test boundaries.
 * @returns Hardware facts,live resources and accepted serial;never a frame-time snapshot or new resource.
 */
export function readModelGlobeOwner() {
  const info = backend.adapterInfo;
  return {
    adapter: {
      vendor: info.vendor,
      architecture: info.architecture,
      device: info.device,
      description: info.description,
      isFallbackAdapter: info.isFallbackAdapter,
    },
    resources: {
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      registry: backend.resources.resourceCount,
    },
    serial: backend.frameSubmissionSerial,
    frameActive: backend.frameActive,
  };
}
