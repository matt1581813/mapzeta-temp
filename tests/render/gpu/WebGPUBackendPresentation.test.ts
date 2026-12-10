import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';

/** Native canvas texture port only;the actual Backend decides when to retain,replace and destroy it. */
class NativeTexture {
  destroyed = 0;
  /**
   * @param id External native identity.
   * @param events Native call observations,not a lifetime algorithm.
   */
  constructor(
    readonly id: string,
    private readonly events: string[]
  ) {}
  /** Native validation rejects a view of an explicitly destroyed texture. */
  createView(): GPUTextureView {
    this.events.push('view:' + this.id);
    if (this.destroyed !== 0) {
      throw new Error('Native texture is destroyed.');
    }
    return {} as GPUTextureView;
  }
  /** Record actual explicit native destruction without emulating automatic canvas expiry. */
  destroy(): void {
    this.events.push('destroy:' + this.id);
    this.destroyed++;
  }
}

/**
 * @private Build a real Backend over externally controlled canvas identities and a native submit-failure port.
 * Modification: Codex,2026-11-01;model the native attachment WebIDL choice while preserving real Backend ownership and submissions.
 * @param supportsTexture Native WebIDL accepts GPUTexture color attachments;false retains old explicit-view lifetime assertions.
 * @returns Actual Backend,external texture/context/device observations and explicit cleanup.
 * @throws Actual Backend initialization failure.
 */
async function _fixture(supportsTexture = false) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const originalUsage = Object.getOwnPropertyDescriptor(globalThis, 'GPUTextureUsage');
  const events: string[] = [];
  const attachments: GPURenderPassColorAttachment['view'][] = [];
  const a = new NativeTexture('a', events);
  const b = new NativeTexture('b', events);
  const context = {
    current: a,
    /** Native canvas creation only. */ configure(): void {
      events.push('configure');
    },
    /** Native canvas detachment only. */ unconfigure(): void {
      events.push('unconfigure');
    },
    /** The native provider may return the same identity repeatedly in one event turn. */ getCurrentTexture(): GPUTexture {
      events.push('get:' + this.current.id);
      return this.current as unknown as GPUTexture;
    },
  };
  const device = {
    limits: { maxTextureDimension2D: 8192 },
    failSubmit: false,
    destroys: 0,
    queue: {
      /** Actual external native queue acceptance or failure. */ submit(): void {
        events.push('submit');
        if (device.failSubmit) {
          throw new Error('Actual native submit failed.');
        }
      },
    },
    /** A native temporary allocation used solely by the real initialization probe. */
    createTexture(): GPUTexture {
      return new NativeTexture('capability', events) as unknown as GPUTexture;
    },
    /** Native clear pass/command recording only;no frame,resource or retirement behavior is reproduced here. */
    createCommandEncoder(): GPUCommandEncoder {
      return {
        /** Native WebIDL conversion differs only at this external boundary. */ beginRenderPass(
          descriptor: GPURenderPassDescriptor
        ) {
          const attachment = Array.from(descriptor.colorAttachments)[0]!;
          if (attachment.view instanceof NativeTexture && !supportsTexture) {
            throw new TypeError('GPUTextureView required by native WebIDL');
          }
          attachments.push(attachment.view);
          return { /** Native pass end. */ end() {} };
        },
        /** Native command-buffer creation. */ finish() {
          return {};
        },
      } as unknown as GPUCommandEncoder;
    },
    /** Native device teardown only. */ destroy(): void {
      events.push('device.destroy');
      this.destroys++;
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      gpu: {
        /** External adapter creation. */ requestAdapter: async () => ({
          info: { vendor: 'native-presentation-port' },
          /** External device creation. */ requestDevice: async () => device,
        }),
        /** External context format. */ getPreferredCanvasFormat: () => 'rgba8unorm',
      },
    },
  });
  Object.defineProperty(globalThis, 'GPUTextureUsage', {
    configurable: true,
    value: { RENDER_ATTACHMENT: 16 },
  });
  const canvas = {
    width: 4,
    height: 4,
    /** Native context acquisition. */ getContext: () => context,
  } as unknown as OffscreenCanvas;
  const backend = await WebGPUBackend.create(
    canvas,
    { width: 4, height: 4, clearColor: [0, 0, 0, 1] },
    { r: 0, g: 0, b: 0, a: 1 }
  );
  events.length = 0;
  attachments.length = 0;
  return {
    backend,
    context,
    device,
    a,
    b,
    events,
    attachments,
    /** Close actual owners and restore only this fixture's native boundary. */ close() {
      backend.destroy();
      if (original === undefined) {
        Reflect.deleteProperty(globalThis, 'navigator');
      } else {
        Object.defineProperty(globalThis, 'navigator', original);
      }
      if (originalUsage === undefined) {
        Reflect.deleteProperty(globalThis, 'GPUTextureUsage');
      } else {
        Object.defineProperty(globalThis, 'GPUTextureUsage', originalUsage);
      }
    },
  };
}

/** Same-frame repeated borrowing must not destroy the current texture;replacement requires the next native identity first. */
test('Backend retires a canvas texture only after a distinct native replacement is acquired', async () => {
  const f = await _fixture();
  try {
    f.backend.draw();
    f.backend.draw();
    assert.equal(f.a.destroyed, 0);
    assert.equal(f.backend.frameSubmissionSerial, 2);
    f.context.current = f.b;
    f.backend.draw();
    assert.equal(f.a.destroyed, 1);
    assert.equal(f.b.destroyed, 0);
    assert.ok(f.events.indexOf('get:b') < f.events.indexOf('destroy:a'));
    assert.ok(f.events.indexOf('destroy:a') < f.events.indexOf('view:b'));
    f.backend.destroy();
    assert.equal(f.b.destroyed, 1);
    assert.ok(f.events.indexOf('unconfigure') < f.events.indexOf('destroy:b'));
    assert.ok(f.events.indexOf('destroy:b') < f.events.indexOf('device.destroy'));
    f.backend.destroy();
    assert.equal(f.b.destroyed, 1);
    assert.equal(f.device.destroys, 1);
  } finally {
    f.close();
  }
});

/** Failed submission does not establish canvas expiry;the same current identity must remain usable for recovery. */
test('Backend preserves a failed-frame current texture until the native canvas actually replaces it', async () => {
  const f = await _fixture();
  try {
    f.device.failSubmit = true;
    assert.throws(() => f.backend.draw(), /Actual native submit failed/);
    assert.equal(f.backend.frameActive, false);
    assert.equal(f.a.destroyed, 0);
    f.device.failSubmit = false;
    f.backend.draw();
    assert.equal(f.a.destroyed, 0);
    f.context.current = f.b;
    f.backend.draw();
    assert.equal(f.a.destroyed, 1);
    assert.equal(f.b.destroyed, 0);
  } finally {
    f.close();
  }
});

/** Accepted canvas extent publication ends the old presentation lease independently of a later draw or pause. */
test('Backend retires the final presentation identity on actual resize and teardown', async () => {
  const f = await _fixture();
  try {
    f.backend.draw();
    const pending = f.backend.prepareResize(8, 6);
    assert.equal(f.a.destroyed, 0);
    f.backend.publishResize(pending);
    assert.equal(f.a.destroyed, 1);
    f.context.current = f.b;
    f.backend.draw();
    assert.equal(f.b.destroyed, 0);
    f.backend.destroy();
    assert.equal(f.b.destroyed, 1);
    assert.equal(f.backend.textureCount, 0);
    assert.equal(f.backend.bufferCount, 0);
    assert.equal(f.backend.resources.resourceCount, 0);
  } finally {
    f.close();
  }
});

/** The actual Backend must pass fresh native textures directly when initialization admits the standard shorthand. */
test('Backend avoids explicit presentation views without reusing an expired frame', async () => {
  const f = await _fixture(true);
  try {
    f.backend.draw();
    f.context.current = f.b;
    f.backend.draw();
    assert.equal(f.backend.frameSubmissionSerial, 2);
    assert.deepEqual(f.attachments, [f.a, f.b]);
    assert.equal(f.events.filter((event) => event.startsWith('view:')).length, 0);
    assert.equal(f.a.destroyed, 1);
    assert.equal(f.b.destroyed, 0);
  } finally {
    f.close();
  }
});
