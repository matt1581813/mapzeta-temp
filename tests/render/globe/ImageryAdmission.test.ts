import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { ResourceClient } from '../../../src/render/resources/ResourceClient.js';
import type { ResourcePort } from '../../../src/render/resources/ResourceClient.js';
import { RESOURCE_PROTOCOL_VERSION as version } from '../../../src/shared/protocol/ResourceProtocol.js';
import { readImageryLayerOptions } from '../../../src/shared/protocol/ImageryProtocol.js';
import { ImageryTextureLoader } from '../../../src/render/features/imagery/ImageryTextureLoader.js';
import { ImageryTextureArrayPool } from '../../../src/render/globe/imagery/ImageryTextureArrayPool.js';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

/** External native port only;actual admission,source sharing,texture demand and cancellation are production implementations. */
class Port implements ResourcePort {
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null;
  onmessageerror: ((event: MessageEvent<unknown>) => void) | null = null;
  readonly sent: { type: string; id: number; operation?: string }[] = [];
  /** Retain real outbound protocol packets without completing the intentionally held images. */
  postMessage(value: unknown): void {
    this.sent.push(structuredClone(value) as (typeof this.sent)[number]);
  }
  /** Native start is a no-op at this external boundary. */
  start(): void {}
  /** Native close is observed through actual owner cancellation. */
  close(): void {}
  /** Deliver an actual external handshake/result. */
  emit(value: unknown): void {
    this.onmessage?.({ data: value } as MessageEvent<unknown>);
  }
}
const owners: { loader: ImageryTextureLoader; pool: ImageryTextureArrayPool; client: ResourceClient }[] = [];
/** Finish real cancellation continuations after the intentionally held transport has been closed. */
afterEach(async () => {
  for (const owner of owners) {
    owner.loader.destroy();
    owner.pool.destroy();
    owner.client.destroy();
  }
  owners.length = 0;
  await setImmediate();
});
/**
 * @private Prepare actual source demand over an intentionally held native transport.
 * @param maximumQueuedRequests Native waiting capacity.
 * @param maximumRequestsPerServer Actual host limit.
 * @param count Independent sources to acquire.
 * @param nativeBackend Optional real Backend for delivered-image GPU ownership;held-image tests need no GPU methods.
 * @param maximumBytes Optional explicit pool budget,including zero for the readiness/residency boundary.
 * @returns Actual port/client/loader/pool owners,source handles,leases and the notification observer.
 * @throws Source or native owner preparation failures.
 * Modification: Codex,2026-10-31 — extend the existing transport fixture to complete a real one-level source through the production Backend/mipmap/array owners.
 */
async function _fixture(
  maximumQueuedRequests: number,
  maximumRequestsPerServer = 1,
  count = 20,
  nativeBackend?: WebGPUBackend,
  maximumBytes?: number
) {
  const port = new Port();
  const opening = ResourceClient.connect(port, {
    scheduling: { maximumQueuedRequests, maximumRequestsPerServer },
    publication: { maxPending: 256 },
  });
  port.emit({ type: 'ready', version, maximumInFlight: 64 });
  const client = await opening;
  const backend = nativeBackend ?? ({ deviceGeneration: 1 } as WebGPUBackend);
  const pool = new ImageryTextureArrayPool({
    backend,
    ...(maximumBytes === undefined ? {} : { maximumBytes }),
  });
  const loader = new ImageryTextureLoader(backend, client, pool);
  const observer = {
    /** Actual demand owner notification;no scheduling algorithm is implemented here. */ imageChanged() {},
  };
  owners.push({ loader, pool, client });
  const leases = [];
  const sources = [];
  for (let index = 0; index < count; index++) {
    const configuration = readImageryLayerOptions({
      source: { type: 'url-template', url: 'https://a.example/{z}/{x}/{y}.png?layer=' + index },
    }).configuration.source;
    const source = await loader.open(configuration);
    sources.push(source);
    leases.push(loader.acquire(source, 0, 0, 0, false, observer));
  }
  return { port, client, loader, pool, leases, sources, observer };
}
/** The actual full-screen failure was a bounded waiting policy error promoted into permanent source failure. */
test('imagery keeps excess demand queued before native waiting capacity overflows', async () => {
  const f = await _fixture(2);
  f.loader.dispatch();
  await setImmediate();
  assert.equal(f.client.diagnostics.serverAdmission.queueDrops, 0);
  assert.equal(f.client.diagnostics.serverAdmission.queuedBusiness, 2);
  assert.equal(f.port.sent.filter((packet) => packet.type === 'request').length, 1);
  assert.equal(f.leases.filter((lease) => lease.state === 'failed').length, 0);
  assert.equal(f.leases.filter((lease) => lease.state === 'queued').length, 17);
  assert.equal(f.loader.pending, 20);
});
/** Preserve the existing zero-capacity contract:executable work starts,others remain with their actual content owner. */
test('imagery with zero waiting capacity still starts immediate native work and retains the remainder', async () => {
  const f = await _fixture(0);
  f.loader.dispatch();
  await setImmediate();
  assert.equal(f.client.diagnostics.serverAdmission.queueDrops, 0);
  assert.equal(f.port.sent.filter((packet) => packet.type === 'request').length, 1);
  assert.equal(f.leases.filter((lease) => lease.state === 'queued').length, 19);
  assert.equal(f.leases.filter((lease) => lease.state === 'failed').length, 0);
});
/** A genuine higher-priority displacement must retry the same live lease without recreating image demand or poisoning its base Promise. */
test('imagery requeues an actual priority victim and later reuses its existing lease', async () => {
  const f = await _fixture(2, 0, 2);
  f.loader.dispatch();
  await setImmediate();
  const original = f.leases[1]!;
  const high = f.client.fetch({ url: 'https://a.example/high' }, -1);
  void high.promise.catch(() => {});
  await setImmediate();
  assert.equal(f.client.diagnostics.serverAdmission.queueDrops, 1);
  assert.equal(original.state, 'queued');
  assert.equal(f.loader.pending, 2);
  f.client.configureScheduling({ maximumRequestsPerServer: 1 });
  f.loader.dispatch();
  await setImmediate();
  assert.equal(f.leases[1], original);
  assert.equal(original.state, 'loading');
  assert.equal(f.client.diagnostics.serverAdmission.queueDrops, 1);
  assert.equal(f.client.diagnostics.serverAdmission.queuedBusiness, 2);
  assert.equal(f.loader.pending, 2);
  high.cancel();
});
/** The original Resource scheduler allows a ready second host even when another host is disabled and waiting capacity is zero. */
test('blocked imagery rotates bounded demand instead of hiding an immediately executable second host', async () => {
  const f = await _fixture(0, 0);
  f.client.configureScheduling({ requestsByServer: { 'b.example:443': 1 } });
  const configuration = readImageryLayerOptions({
    source: { type: 'url-template', url: 'https://b.example/{z}/{x}/{y}.png' },
  }).configuration.source;
  const source = await f.loader.open(configuration);
  const lease = f.loader.acquire(source, 0, 0, 0, false, f.observer);
  f.loader.dispatch();
  await setImmediate();
  assert.equal(lease.state, 'loading');
  assert.equal(f.port.sent.filter((packet) => packet.type === 'request').length, 1);
  assert.equal(f.client.diagnostics.serverAdmission.queueDrops, 0);
  assert.ok(f.leases.every((lease) => lease.state === 'queued'));
});
/** Native HTTP/decoder errors are not admission victims;the actual observer must still receive a terminal failure. */
test(
  'imagery preserves an actual native HTTP failure without silently requeueing it',
  { timeout: 2000 },
  async () => {
    const f = await _fixture(2, 1, 1);
    let changed!: () => void;
    const notification = new Promise<void>((resolve) => {
      changed = resolve;
    });
    f.observer.imageChanged = changed;
    f.loader.dispatch();
    const packet = f.port.sent.find((packet) => packet.type === 'request')!;
    f.port.emit({
      type: 'result',
      version,
      id: packet.id,
      operation: 'image',
      success: false,
      error: { name: 'ResourceRequestError', message: 'HTTP 503', statusCode: 503 },
    });
    await notification;
    assert.equal(f.leases[0]!.state, 'failed');
    assert.equal((f.leases[0]!.error as Error).message, 'HTTP 503');
    f.loader.dispatch();
    assert.equal(f.port.sent.filter((packet) => packet.type === 'request').length, 1);
    assert.equal(f.loader.pending, 0);
  }
);
/** A displaced same-image native/geographic pair shares one new base operation and retains both original variant identities. */
test('shared projection variants recover together from one rejected base Promise', async () => {
  const f = await _fixture(1, 0, 1);
  const other = f.loader.acquire(f.sources[0]!, 0, 0, 0, true, f.observer);
  f.loader.dispatch();
  const high = f.client.fetch({ url: 'https://a.example/high' }, -1);
  void high.promise.catch(() => {});
  await setImmediate();
  assert.equal(f.leases[0]!.state, 'queued');
  assert.equal(other.state, 'queued');
  assert.equal(f.loader.pending, 2);
  f.client.configureScheduling({ maximumRequestsPerServer: 1 });
  f.loader.dispatch();
  await setImmediate();
  assert.equal(f.leases[0]!.state, 'loading');
  assert.equal(other.state, 'loading');
  assert.equal(f.client.diagnostics.serverAdmission.queuedBusiness, 1);
  assert.equal(f.client.diagnostics.serverAdmission.queueDrops, 1);
  assert.equal(f.loader.pending, 2);
  high.cancel();
});
/** Unselected decoded/GPU-ready imagery must not consume the render consumer's finite array budget. */
test(
  'image readiness preserves an unresident source when the array bank budget is zero',
  { timeout: 3000 },
  async () => {
    class Bitmap {
      readonly width = 1;
      readonly height = 1;
      /** Native bitmap ownership only;no pixels or product selection are simulated. */ close(): void {}
    }
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const originalBitmap = Object.getOwnPropertyDescriptor(globalThis, 'ImageBitmap');
    const originalDecode = Object.getOwnPropertyDescriptor(globalThis, 'createImageBitmap');
    const native = {
      limits: { maxTextureDimension2D: 8192, maxTextureArrayLayers: 2 },
      queue: { /** Native upload port only. */ copyExternalImageToTexture(): void {} },
      /** Native initialization probe may encode an unsubmitted pass. */
      createCommandEncoder(): GPUCommandEncoder {
        return {
          beginRenderPass() {
            return { end() {} };
          },
        } as unknown as GPUCommandEncoder;
      },
      /** Preserve native texture metadata;actual Backend,pool,loader and mipmap service own admission and lifetime. */
      createTexture(descriptor: GPUTextureDescriptor): GPUTexture {
        const size = descriptor.size as GPUExtent3DDict;
        return {
          width: size.width,
          height: size.height ?? 1,
          depthOrArrayLayers: size.depthOrArrayLayers ?? 1,
          mipLevelCount: descriptor.mipLevelCount ?? 1,
          format: descriptor.format,
          dimension: '2d',
          sampleCount: 1,
          usage: descriptor.usage,
          /** Native release port only. */ destroy(): void {},
        } as GPUTexture;
      },
      /** Native device release only. */ destroy(): void {},
    };
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        gpu: {
          /** External adapter creation. */ requestAdapter: async () => ({
            info: { vendor: 'source-readiness-native-port' },
            /** External device creation. */ requestDevice: async () => native,
          }),
          /** Native context format. */ getPreferredCanvasFormat: () => 'rgba8unorm',
        },
      },
    });
    Object.defineProperty(globalThis, 'ImageBitmap', { configurable: true, value: Bitmap });
    Object.defineProperty(globalThis, 'createImageBitmap', {
      configurable: true,
      /** Native independent clone only. */ value: async () => new Bitmap(),
    });
    Object.assign(globalThis, {
      GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
    });
    const canvas = {
      width: 1,
      height: 1,
      /** Native context port only. */ getContext() {
        return {
          /** Native setup only. */ configure(): void {},
          /** Native release only. */ unconfigure(): void {},
        };
      },
    } as unknown as OffscreenCanvas;
    const backend = await WebGPUBackend.create(
      canvas,
      { width: 1, height: 1, clearColor: [0, 0, 0, 1] },
      { r: 0, g: 0, b: 0, a: 1 }
    );
    try {
      const f = await _fixture(2, 1, 1, backend, 0);
      let changed!: () => void;
      const notification = new Promise<void>((resolve) => {
        changed = resolve;
      });
      f.observer.imageChanged = changed;
      f.loader.dispatch();
      const request = f.port.sent.find((packet) => packet.type === 'request')!;
      f.port.emit({
        type: 'result',
        version,
        id: request.id,
        operation: 'image',
        success: true,
        opaque: false,
        result: new Bitmap(),
      });
      await notification;
      assert.equal(
        f.leases[0]!.state,
        'ready',
        'Ready source pixels do not require a render-array reservation'
      );
      assert.ok(f.leases[0]!.receipt);
      assert.equal(f.loader.pending, 0);
      assert.equal(f.pool.sourceCount, 1);
      assert.equal(f.pool.statistics.residentLayers, 0);
      assert.equal(f.pool.statistics.allocatedBytes, 0);
      assert.equal(f.pool.statistics.reservationFailures, 0);
      f.loader.destroy();
      f.pool.destroy();
      assert.equal(backend.textureCount, 0);
    } finally {
      backend.destroy();
      if (originalNavigator === undefined) {
        Reflect.deleteProperty(globalThis, 'navigator');
      } else {
        Object.defineProperty(globalThis, 'navigator', originalNavigator);
      }
      if (originalBitmap === undefined) {
        Reflect.deleteProperty(globalThis, 'ImageBitmap');
      } else {
        Object.defineProperty(globalThis, 'ImageBitmap', originalBitmap);
      }
      if (originalDecode === undefined) {
        Reflect.deleteProperty(globalThis, 'createImageBitmap');
      } else {
        Object.defineProperty(globalThis, 'createImageBitmap', originalDecode);
      }
    }
  }
);
/** Teardown of a genuine retry victim must revoke its same-node retry before native capacity can reopen. */
test('cancelled imagery admission demand never revives after capacity reopens', async () => {
  const f = await _fixture(1, 0, 1);
  f.loader.dispatch();
  const high = f.client.fetch({ url: 'https://a.example/high' }, -1);
  void high.promise.catch(() => {});
  await setImmediate();
  assert.equal(f.client.diagnostics.serverAdmission.queueDrops, 1);
  assert.equal(f.leases[0]!.state, 'queued');
  f.loader.destroy();
  await setImmediate();
  assert.equal(f.loader.pending, 0);
  f.client.configureScheduling({ maximumRequestsPerServer: 1 });
  f.loader.dispatch();
  assert.ok(f.leases.every((lease) => lease.state === 'cancelled'));
  assert.equal(f.port.sent.filter((packet) => packet.type === 'request').length, 1);
  high.cancel();
});
