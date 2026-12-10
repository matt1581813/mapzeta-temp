import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Matrix4, Cartesian3, FixedFrameTransforms } from '@cesium/core';
import {
  EnvironmentConfiguration,
  environmentRequest,
} from '../../src/shared/environment/EnvironmentConfiguration.js';
import { validateVolumePipeline } from '../../src/shared/volume/HomogeneousVolume.js';

it('captures a geographic affine volume without retaining caller aliases', () => {
  const matrix = FixedFrameTransforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(120, 30, 1000));
  const dimensions: [number, number, number] = [200, 300, 400];
  const owner = new EnvironmentConfiguration();
  owner.update({
    volumes: [
      { modelMatrix: matrix, dimensions, extinctionPerMeter: 0.01, scatteringAlbedo: [0.5, 0.6, 0.7] },
    ],
  });
  const snapshot = owner.getSnapshot();
  assert.equal(snapshot.volumes.length, 1);
  assert.equal(snapshot.volumes[0]!.modelMatrix[12], matrix[12]);
  Matrix4.setTranslation(matrix, Cartesian3.ZERO, matrix);
  dimensions[0] = 0;
  assert.equal(snapshot.volumes[0]!.dimensions[0], 200);
  assert.notEqual(snapshot.volumes[0]!.modelMatrix[12], 0);
  assert.ok(Object.isFrozen(snapshot.volumes[0]!.modelMatrix));
  assert.equal(owner.effectEnabled, true);
  assert.equal(owner.update(snapshot), false);
  const revision = owner.revision;
  assert.equal(owner.update(structuredClone(environmentRequest(snapshot))), false);
  assert.equal(owner.revision, revision);
  assert.strictEqual(owner.getSnapshot(), snapshot);
  owner.update({});
  assert.equal(owner.effectEnabled, false);
  assert.equal(owner.getSnapshot().volumes.length, 0);
});

it('rejects unsupported or singular inputs before replacing the current environment', () => {
  const good = {
    modelMatrix: Matrix4.clone(Matrix4.IDENTITY),
    dimensions: [10, 10, 10],
    extinctionPerMeter: 0.1,
  };
  const owner = new EnvironmentConfiguration();
  owner.update({ volumes: [good] });
  const old = owner.getSnapshot();
  const singular = Matrix4.fromScale(new Cartesian3(0, 1, 1));
  for (const value of [
    { ...good, dimensions: [0, 10, 10] },
    { ...good, extinctionPerMeter: -1 },
    { ...good, extinctionPerMeter: 1e38 },
    { ...good, scatteringAlbedo: null },
    { ...good, scatteringAlbedo: [2, 0, 0] },
    { ...good, modelMatrix: singular },
    { ...good, modelMatrix: Matrix4.fromScale(Cartesian3.ZERO) },
    { ...good, show: 1 },
    { ...good, show: null },
    { ...good, unsupported: 1 },
  ]) {
    assert.throws(() => owner.update({ volumes: [value] }));
    assert.equal(owner.getSnapshot(), old);
  }
  assert.throws(() => owner.update({ volumes: Array(5).fill(good) }));
  let calls = 0;
  assert.throws(() =>
    owner.update({
      volumes: [
        {
          ...good,
          get extinctionPerMeter() {
            calls++;
            return 1;
          },
        },
      ],
    })
  );
  assert.equal(calls, 0);
});

it('keeps zero extinction and hidden volumes explicit and admits only the implemented pipeline', () => {
  const env = EnvironmentConfiguration.normalize({
    volumes: [{ modelMatrix: Matrix4.IDENTITY, dimensions: [1, 1, 1], extinctionPerMeter: 0, show: false }],
  });
  assert.equal(env.volumes[0]!.extinctionPerMeter, 0);
  assert.equal(env.volumes[0]!.show, false);
  validateVolumePipeline(env, true, 'off');
  assert.throws(() => validateVolumePipeline(env, false, 'off'), /HDR/);
  assert.throws(() => validateVolumePipeline(env, true, 'taa'), /TAA/);
  assert.throws(
    () => EnvironmentConfiguration.normalize({ volumes: env.volumes, atmosphere: { enabled: true } }),
    /atmosphere/
  );
  validateVolumePipeline(EnvironmentConfiguration.normalize({}), false, 'taa');
});
