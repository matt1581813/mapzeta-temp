import assert from 'node:assert/strict';
import test from 'node:test';
import { Cartesian3 } from '@cesium/core';
import { CloudEnvironment } from '../../../../src/render/features/volume/clouds/CloudEnvironment.ts';

test('synchronous rejection of the local weight request cancels the solar request and permits retry', async () => {
  const base = 'https://example.invalid/clouds/';
  const capacity = new Error('Resource capacity');
  const pending = Promise.withResolvers();
  let attempts = 0;
  let cancellations = 0;
  const resources = {
    fetch({ url }) {
      attempts++;
      if (attempts === 1) {
        assert.equal(url, base + 'solar_student_v2.bin');
        return {
          promise: pending.promise,
          cancel() {
            cancellations++;
            pending.reject(new Error('Cancelled'));
          },
        };
      }
      if (attempts === 2) {
        assert.equal(url, base + 'local_student_v1.bin');
        throw capacity;
      }
      return {
        promise: Promise.resolve(new ArrayBuffer(url.endsWith('local_student_v1.bin') ? 2000 : 17312)),
        cancel() {},
      };
    },
  };
  const owner = new CloudEnvironment({}, resources, new Cartesian3(), base, () => {});
  await assert.rejects(owner._loadWeights(base), (error) => error === capacity);
  assert.equal(cancellations, 1);
  const retry = owner._loadWeights(base);
  assert.equal(owner._loadWeights(base), retry);
  const weights = await retry;
  assert.deepEqual([weights.solarWeights.byteLength, weights.localWeights.byteLength], [17312, 2000]);
  assert.equal(attempts, 4);
  owner.destroy();
});
