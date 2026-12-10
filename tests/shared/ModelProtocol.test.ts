import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Cartesian3, FixedFrameTransforms, Matrix4 } from '@cesium/core';
import {
  readModelOptions,
  readModelCreateConfiguration,
  readModelTransformPatch,
  readModelSnapshot,
} from '../../src/shared/protocol/ModelProtocol.js';

it('captures a main-thread geographic Matrix4 once and preserves ECEF precision', () => {
  const matrix = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(114, 30, 15));
  const expected = Matrix4.toArray(matrix);
  const options = readModelOptions({ url: 'Box.gltf', modelMatrix: matrix, scale: 10 });
  Matrix4.setTranslation(matrix, new Cartesian3(matrix[12]! + 100, matrix[13]!, matrix[14]!), matrix);
  assert.deepEqual(options.configuration.modelMatrix, expected);
  assert.equal(options.configuration.scale, 10);
  assert.equal(options.configuration.source.url, 'Box.gltf');
  assert.equal(options.configuration.heightReference, 0);
});
it('retains Cesium-shaped defaults and separates the local abort signal from clone-safe configuration', () => {
  const signal = new AbortController().signal;
  const prepared = readModelOptions({ url: 'Box.gltf', signal });
  assert.deepEqual(prepared.configuration.modelMatrix, Matrix4.toArray(Matrix4.IDENTITY));
  assert.equal(prepared.configuration.show, true);
  assert.equal(prepared.configuration.scale, 1);
  assert.equal(prepared.signal, signal);
  assert.equal(Object.hasOwn(prepared.configuration.source, 'signal'), false);
  assert.doesNotThrow(() => structuredClone(prepared.configuration));
});
it('rejects unsupported height modes and malformed new transform/source inputs at entry', () => {
  assert.throws(() => readModelOptions({ url: 'Box.gltf', heightReference: 1 }), /height|ellipsoid/);
  for (const scale of [-1, NaN, Infinity]) {
    assert.throws(() => readModelOptions({ url: 'Box.gltf', scale }));
  }
  assert.throws(() => readModelOptions({ url: 'Box.gltf', show: 1 }));
  assert.throws(() => readModelOptions({ url: 'Box.gltf', modelMatrix: [1, 2, 3] }));
  assert.throws(() => readModelOptions({ url: 'Box.gltf', shader: 'not admitted' }));
  assert.throws(() => readModelOptions({ url: 'Box.gltf', retryCallback: () => true }));
});
it('admits clone-safe configuration at Worker ingress and preserves fixed partial-transform values', () => {
  const input = readModelOptions({ url: 'Box.gltf', scale: 10 }).configuration;
  const prepared = readModelCreateConfiguration(structuredClone(input));
  assert.equal(prepared.source.url, 'Box.gltf');
  assert.equal(prepared.scale, 10);
  assert.deepEqual(readModelTransformPatch({ scale: 5 }), { scale: 5 });
  const matrix = Matrix4.toArray(Matrix4.IDENTITY);
  const patch = readModelTransformPatch({ modelMatrix: matrix });
  matrix[12] = 100;
  assert.equal(patch.modelMatrix![12], 0);
  assert.throws(() => readModelTransformPatch({}));
});
it('keeps glTF as the default and routes the explicit Nanite type through a clone-safe source', () => {
  assert.equal(readModelOptions({ url: 'Box.gltf' }).configuration.type, undefined);
  const configuration = readModelOptions({ type: 'nanite', url: 'viewer.json', show: false }).configuration;
  assert.equal(readModelCreateConfiguration(structuredClone(configuration)).type, 'nanite');
  assert.equal(configuration.show, false);
  assert.throws(() => readModelOptions({ type: 'unknown', url: 'viewer.json' }), /Model type/);
  assert.throws(
    () => readModelOptions({ type: 'nanite', url: 'viewer.json', cacheKey: 'native' }),
    /package transport/
  );
});
it('carries an optional MZTT detail pool budget through the public and Scene Worker boundaries', () => {
  const mztt = { byteLength: 4096, bounds: [0, 0, 0, 1] };
  const options = { type: 'mztt', url: 'https://example.test/tile.mztt', mztt };
  const original = readModelOptions(options).configuration;
  const retiredDescriptor = { ...mztt, sha256: '0'.repeat(64) };
  assert.throws(() => readModelOptions({ ...options, mztt: retiredDescriptor }), /sha256/i);
  assert.throws(() => readModelCreateConfiguration({ ...original, mztt: retiredDescriptor }), /sha256/i);
  assert.equal('sha256' in readModelCreateConfiguration(structuredClone(original)).mztt!, false);
  assert.equal(
    readModelCreateConfiguration(structuredClone(original)).mztt?.detailPoolBudgetBytes,
    undefined
  );
  const budget = 64 * 1024 * 1024;
  const configured = readModelOptions({ ...options, mztt: { ...mztt, detailPoolBudgetBytes: budget } });
  assert.equal(
    readModelCreateConfiguration(structuredClone(configured.configuration)).mztt?.detailPoolBudgetBytes,
    budget
  );
  for (const invalid of [0, -1, 1.5, '64', Number.MAX_SAFE_INTEGER + 1]) {
    const descriptor = { ...mztt, detailPoolBudgetBytes: invalid };
    assert.throws(() => readModelOptions({ ...options, mztt: descriptor }), /detailPoolBudgetBytes/);
    assert.throws(
      () => readModelCreateConfiguration({ ...original, mztt: descriptor }),
      /detailPoolBudgetBytes/
    );
  }
});
it('adopts real ready/failed/destroyed model states and rejects corrupt external identities/bounds', () => {
  const state = {
    id: 1,
    status: 'ready',
    revision: 1,
    show: true,
    scale: 10,
    modelMatrix: Matrix4.toArray(Matrix4.IDENTITY),
    heightReference: 0,
    boundingSphere: { center: [1, 2, 3], radius: Math.sqrt(3) * 5 },
  };
  assert.equal(readModelSnapshot(state).boundingSphere!.radius, state.boundingSphere.radius);
  assert.throws(() => readModelSnapshot({ ...state, id: 0 }));
  assert.throws(() => readModelSnapshot({ ...state, boundingSphere: { center: [1, 2, 3], radius: NaN } }));
  assert.throws(() => readModelSnapshot({ ...state, status: 'pretend' }));
  assert.doesNotThrow(() =>
    readModelSnapshot({ ...state, status: 'failed', error: { name: 'Error', message: 'unsupported' } })
  );
  assert.doesNotThrow(() => readModelSnapshot({ ...state, status: 'destroyed' }));
});
