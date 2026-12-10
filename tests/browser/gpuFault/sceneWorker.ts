/// <reference types="@webgpu/types" />
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import { SceneWorkerRuntime } from '../../../src/render/runtime/SceneWorkerRuntime.js';
import type { GpuResourceReference } from '../../../src/render/gpu/GpuResourceRegistry.js';

interface ProbeScope extends DedicatedWorkerGlobalScope {
  gpuFaultProbe: {
    seedResources(): void;
    trigger(kind: 'deviceLost' | 'uncapturedValidation'): void;
    capture(): unknown;
  };
}
const scope = self as unknown as ProbeScope;
const runtime = new SceneWorkerRuntime(scope);
const create = WebGPUBackend.create;
let backend: WebGPUBackend;
let creates = 0;
let nativeLost = 0;
let nativeErrors = 0;
let lostReason: string | undefined;
const nativeErrorMessages: string[] = [];
const references: GpuResourceReference[] = [];

/** Observe the actual single Backend created by the production runtime;no replacement renderer or extra owner.
 * @param canvas Actual transferred canvas.
 * @param surface Admitted surface.
 * @param clear Actual Scene-owned color.
 * @returns Original actual GPU Backend after attaching native-event observers.
 * @throws Original native initialization failure.
 */
WebGPUBackend.create = async function (canvas, surface, clear) {
  backend = await create(canvas, surface, clear);
  creates++;
  /** Record the real promise result;the production runtime remains responsible for fault/stop policy. */
  void backend.device.lost.then((info) => {
    nativeLost++;
    lostReason = info.reason;
  });
  /** Do not cancel/prevent the actual event;production listener must receive it normally. */
  backend.device.addEventListener('uncapturederror', (event) => {
    nativeErrors++;
    nativeErrorMessages.push(event.error.message);
  });
  return backend;
};

scope.gpuFaultProbe = {
  /** Create three real registered identities so device invalidation must revoke actual retained references. */
  seedResources() {
    const buffer = backend.createBufferResource({
      size: 16,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const texture = backend.createTextureResource({
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    const view = backend.createTextureView(texture);
    const sampler = backend.createSamplerResource();
    references.push(
      backend.resources.get(buffer)!,
      backend.resources.get(view)!,
      backend.resources.get(sampler)!
    );
  },
  /** Inject a fault only into this test Viewer's own real native device;never dispatch a synthetic event or modify runtime logic. */
  trigger(kind) {
    if (kind === 'deviceLost') {
      backend.device.destroy();
    } else {
      backend.device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'storage', minBindingSize: 16 } },
        ],
      });
    }
  },
  /** Capture explicit cold observations;this method is not called by normal frames or used as their scheduling input. */
  capture() {
    const state = runtime as unknown as { _scheduler: { running: boolean }; _resources: { active: boolean } };
    const info = backend.adapterInfo;
    return {
      adapter: { vendor: info.vendor, architecture: info.architecture, description: info.description },
      creates,
      nativeLost,
      nativeErrors,
      lostReason,
      nativeErrorMessages: [...nativeErrorMessages],
      serial: backend.frameSubmissionSerial,
      running: state._scheduler.running,
      resourceActive: state._resources.active,
      deviceGeneration: backend.deviceGeneration,
      backendDestroyed: backend.destroyed,
      frameActive: backend.frameActive,
      registry: backend.resources.resourceCount,
      buffers: backend.bufferCount,
      textures: backend.textureCount,
      referencesLive: references.map((reference) => reference.live),
    };
  },
};

/** Keep the actual production message/runtime path;the cold test probe is reached only through browser diagnostics. */
scope.onmessage = (event) => {
  void runtime.handleMessage(event.data);
};
