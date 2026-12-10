import assert from 'node:assert/strict';
import { it } from 'node:test';
import { readTileDiscardPolicyModule } from '../../../src/shared/imagery/TileDiscardPolicy.js';
import { ImageryTileDiscardPolicy } from '../../../src/render/globe/imagery/ImageryTileDiscardPolicy.js';
import { readImageryLayerOptions } from '../../../src/shared/protocol/ImageryProtocol.js';
import { readSceneCommand, SCENE_PROTOCOL_VERSION } from '../../../src/shared/protocol/SceneProtocol.js';

/** Native bitmap is an external boundary; these callback/lifetime tests never use this placeholder as pixel evidence. */
const image = {} as ImageBitmap;
/**
 * @private Create a controllable real preparation Promise for cancellation/readiness assertions.
 */
function _ready() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

it('captures clone-safe discard module metadata before import and preserves detached options', () => {
  const input = { url: '/policy.js', options: { color: [0, 255, 0] } };
  const prepared = readTileDiscardPolicyModule(input);
  input.options.color[0] = 255;
  assert.deepEqual(prepared, {
    url: '/policy.js',
    exportName: 'createTileDiscardPolicy',
    options: { color: [0, 255, 0] },
  });
  assert.doesNotThrow(() => structuredClone(prepared));
});
it('rejects malformed/executable module metadata at its module-creation boundary', () => {
  for (const value of [
    {},
    { url: '' },
    { url: 42 },
    { url: '/p', exportName: '' },
    { url: '/p', extra: 1 },
    { url: '/p', options: { callback() {} } },
    {
      get url() {
        throw new Error('must not read getter');
      },
    },
  ]) {
    assert.throws(() => readTileDiscardPolicyModule(value));
  }
});
it('requires a real predicate and optional Promise/cleanup contract once when receiving the policy', () => {
  for (const value of [
    null,
    {},
    { shouldDiscardImage: 1 },
    { shouldDiscardImage: () => false, readyPromise: 1 },
    { shouldDiscardImage: () => false, destroy: true },
  ]) {
    assert.throws(() => new ImageryTileDiscardPolicy(value));
  }
});
it('binds predicate receiver state and evaluates valid/invalid images without polling', async () => {
  const handler = {
    discard: false,
    calls: 0,
    shouldDiscardImage() {
      this.calls++;
      return this.discard;
    },
  };
  const policy = new ImageryTileDiscardPolicy(handler);
  const signal = new AbortController().signal;
  assert.equal(await policy.evaluate(image, signal), false);
  handler.discard = true;
  assert.equal(await policy.evaluate(image, signal), true);
  assert.equal(handler.calls, 2);
  policy.destroy();
});
it('waits for actual readiness before invoking the predicate', async () => {
  const ready = _ready();
  let calls = 0;
  const policy = new ImageryTileDiscardPolicy({
    readyPromise: ready.promise,
    shouldDiscardImage() {
      calls++;
      return true;
    },
  });
  const evaluation = policy.evaluate(image, new AbortController().signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 0);
  ready.resolve();
  assert.equal(await evaluation, true);
  assert.equal(calls, 1);
  policy.destroy();
});
it('cancels a waiting image without waiting for an unresolved policy and never evaluates after late readiness', async () => {
  const ready = _ready();
  const controller = new AbortController();
  let calls = 0;
  const policy = new ImageryTileDiscardPolicy({
    readyPromise: ready.promise,
    shouldDiscardImage() {
      calls++;
      return false;
    },
  });
  const evaluation = policy.evaluate(image, controller.signal);
  controller.abort();
  await assert.rejects(evaluation, { name: 'AbortError' });
  ready.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 0);
  policy.destroy();
});
it('destroys the policy owner once and releases all readiness waiters before external preparation ends', async () => {
  const ready = _ready();
  let destroyed = 0;
  let calls = 0;
  const policy = new ImageryTileDiscardPolicy({
    readyPromise: ready.promise,
    shouldDiscardImage() {
      calls++;
      return false;
    },
    destroy() {
      destroyed++;
    },
  });
  const first = policy.evaluate(image, new AbortController().signal);
  const second = policy.evaluate(image, new AbortController().signal);
  policy.destroy();
  policy.destroy();
  await Promise.all([
    assert.rejects(first, { name: 'AbortError' }),
    assert.rejects(second, { name: 'AbortError' }),
  ]);
  assert.equal(destroyed, 1);
  ready.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(calls, 0);
  await assert.rejects(policy.evaluate(image, new AbortController().signal), { name: 'AbortError' });
});
it('does not convert a rejected readiness preparation into success or discard', async () => {
  const ready = _ready();
  const cause = new Error('policy preparation failed');
  const policy = new ImageryTileDiscardPolicy({
    readyPromise: ready.promise,
    shouldDiscardImage: () => false,
  });
  ready.reject(cause);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await assert.rejects(policy.evaluate(image, new AbortController().signal), (error) => error === cause);
  policy.destroy();
});
it('rejects nonboolean predicate output at the application callback boundary', async () => {
  const policy = new ImageryTileDiscardPolicy({ shouldDiscardImage: () => 1 });
  await assert.rejects(policy.evaluate(image, new AbortController().signal), /boolean/);
  policy.destroy();
});
it('captures module options in ordinary source configuration while forbidding main-thread callbacks', () => {
  const input = {
    source: {
      type: 'url-template',
      url: '/tiles',
      tileDiscardPolicyModule: { url: '/policy.js', options: { mode: 'green' } },
    },
  };
  const configuration = readImageryLayerOptions(input).configuration;
  input.source.tileDiscardPolicyModule.options.mode = 'all';
  assert.equal((configuration.source.tileDiscardPolicyModule?.options as { mode: string }).mode, 'green');
  assert.throws(() =>
    readImageryLayerOptions({
      source: { ...input.source, tileDiscardPolicyModule: { url: '/p', options: { callback() {} } } },
    })
  );
});
it('requires discard-capable Scene endpoints for actual source metadata', () => {
  const configuration = readImageryLayerOptions({
    source: { type: 'url-template', url: '/tiles', tileDiscardPolicyModule: { url: '/policy.js' } },
  }).configuration;
  const message = {
    version: SCENE_PROTOCOL_VERSION,
    requestId: 1,
    type: 'createImageryLayer',
    id: 1,
    configuration,
  };
  assert.equal(readSceneCommand(message).type, 'createImageryLayer');
  assert.throws(() => readSceneCommand({ ...message, version: 13 }));
});
