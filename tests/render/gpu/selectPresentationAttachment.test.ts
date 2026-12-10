import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  selectPresentationAttachment,
  createPresentationTextureView,
} from '../../../src/render/gpu/selectPresentationAttachment.js';

/**
 * @private Original four native-boundary cases;the selector under test is always the production function.
 * @param failure Optional native beginRenderPass WebIDL/encoder rejection.
 * @returns Native allocation/pass counters,device and restoration of the browser constant only.
 */
function _fixture(failure?: Error) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'GPUTextureUsage');
  Object.defineProperty(globalThis, 'GPUTextureUsage', {
    configurable: true,
    value: { RENDER_ATTACHMENT: 16 },
  });
  const calls = {
    textures: 0,
    encoders: 0,
    passes: 0,
    ends: 0,
    destroys: 0,
    submits: 0,
    descriptor: undefined as GPUTextureDescriptor | undefined,
  };
  const texture = {
    /** Native temporary destruction observation. */ destroy() {
      calls.destroys++;
    },
  } as GPUTexture;
  const device = {
    /** Native allocation observes the actual descriptor. */ createTexture(descriptor: GPUTextureDescriptor) {
      calls.textures++;
      calls.descriptor = descriptor;
      return texture;
    },
    /** Native encoder creation is independent from WebIDL conversion. */ createCommandEncoder() {
      calls.encoders++;
      return {
        /** Only this external WebIDL call can report unsupported texture attachments. */ beginRenderPass(
          descriptor: GPURenderPassDescriptor
        ) {
          calls.passes++;
          const attachment = Array.from(descriptor.colorAttachments)[0]!;
          assert.equal(attachment.view, texture);
          assert.equal(attachment.storeOp, 'discard');
          if (failure !== undefined) {
            throw failure;
          }
          return {
            /** Native pass end is required even for discarded probe work. */ end() {
              calls.ends++;
            },
          };
        },
      };
    },
    queue: {
      /** A probe submission would be a regression. */ submit() {
        calls.submits++;
      },
    },
  };
  return {
    calls,
    device,
    texture,
    /** Restore this test's external browser constant. */ close() {
      if (previous === undefined) {
        Reflect.deleteProperty(globalThis, 'GPUTextureUsage');
      } else {
        Object.defineProperty(globalThis, 'GPUTextureUsage', previous);
      }
    },
  };
}

/** Original1:selection does not retain one old frame or create explicit wrappers for fresh native textures. */
test('original presentation selector uses each native texture without an explicit view', () => {
  const f = _fixture();
  try {
    const get = selectPresentationAttachment(f.device as unknown as GPUDevice, 'bgra8unorm');
    let views = 0;
    const a = {
      createView() {
        views++;
      },
    };
    const b = {
      createView() {
        views++;
      },
    };
    assert.equal(get(a as GPUTexture), a);
    assert.equal(get(b as GPUTexture), b);
    assert.equal(views, 0);
    assert.deepEqual(f.calls.descriptor?.size, { width: 1, height: 1 });
    assert.equal(f.calls.descriptor?.format, 'bgra8unorm');
    assert.equal(f.calls.descriptor?.usage, 16);
    assert.deepEqual(
      [f.calls.textures, f.calls.encoders, f.calls.passes, f.calls.ends, f.calls.destroys, f.calls.submits],
      [1, 1, 1, 1, 1, 0]
    );
  } finally {
    f.close();
  }
});
/** Original2:one actual synchronous WebIDL rejection selects the retained explicit-view implementation. */
test('original presentation selector preserves explicit views after native WebIDL rejection', () => {
  const f = _fixture(new TypeError('GPUTextureView required'));
  try {
    const get = selectPresentationAttachment(f.device as unknown as GPUDevice, 'bgra8unorm');
    const view = {} as GPUTextureView;
    let views = 0;
    const texture = {
      createView() {
        views++;
        return view;
      },
    } as GPUTexture;
    assert.equal(get, createPresentationTextureView);
    assert.equal(get(texture), view);
    assert.equal(views, 1);
    assert.equal(f.calls.destroys, 1);
    assert.equal(f.calls.submits, 0);
  } finally {
    f.close();
  }
});
/** Original3:non-WebIDL native failures propagate with their original identity after temporary cleanup. */
test('original presentation selector propagates non-WebIDL pass failures', () => {
  const failure = new Error('device encoder failure');
  const f = _fixture(failure);
  try {
    assert.throws(
      () => selectPresentationAttachment(f.device as unknown as GPUDevice, 'bgra8unorm'),
      (error) => error === failure
    );
    assert.equal(f.calls.destroys, 1);
    assert.equal(f.calls.submits, 0);
  } finally {
    f.close();
  }
});
/** Original4:the TypeError catch must not hide a failed command-encoder factory. */
test('original presentation selector propagates encoder factory TypeError', () => {
  const failure = new TypeError('encoder creation failure');
  const f = _fixture();
  try {
    f.device.createCommandEncoder = () => {
      throw failure;
    };
    assert.throws(
      () => selectPresentationAttachment(f.device as unknown as GPUDevice, 'bgra8unorm'),
      (error) => error === failure
    );
    assert.equal(f.calls.passes, 0);
    assert.equal(f.calls.destroys, 1);
    assert.equal(f.calls.submits, 0);
  } finally {
    f.close();
  }
});
