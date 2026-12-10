import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Cartesian3 } from '@cesium/core';
import { Camera } from '../../../src/render/scene/Camera.js';
import { SolarViewState } from '../../../src/render/features/environment/celestial/SolarViewState.js';
import { SolarBloomRegion } from '../../../src/render/features/postProcess/bloom/SolarBloomRegion.js';

/**
 * @private Actual Camera and numeric solar producer supply admitted original clip/angle inputs; no renderer is replaced.
 */
function _fixture() {
  const camera = new Camera(2560, 1440, {
    view: {
      destination: new Cartesian3(0, 0, 6379137),
      orientation: { direction: new Cartesian3(0, 0, -1), up: new Cartesian3(0, 1, 0) },
    },
  });
  const solar = new SolarViewState();
  const celestial = { sunPositionWC: new Cartesian3(0, 0, -149597870700) };
  const region = new SolarBloomRegion();
  return { camera, solar, celestial, region };
}
for (const atmosphere of [false, true]) {
  it('original behind-camera solar region bypass, atmosphere=' + atmosphere, () => {
    const f = _fixture();
    f.celestial.sunPositionWC.z = 149597870700;
    const source = f.solar.updateFrame(f.camera.frameView, f.celestial, undefined);
    f.region.update(f.camera.frameView, source, 2560, 1440);
    assert.equal(f.region.radius, 0);
  });
  it('original front/back/front returns positive radius exactly twice, atmosphere=' + atmosphere, () => {
    const f = _fixture();
    const center = f.region.center;
    const seen = [];
    for (const z of [-149597870700, 149597870700, -149597870700]) {
      f.celestial.sunPositionWC.z = z;
      f.region.update(
        f.camera.frameView,
        f.solar.updateFrame(f.camera.frameView, f.celestial, undefined),
        2560,
        1440
      );
      seen.push(f.region.radius > 0);
      assert.equal(f.region.center, center);
    }
    assert.deepEqual(seen, [true, false, true]);
  });
}
it('original camera tangent has zero solar bloom radius without packing invalid projected center', () => {
  const f = _fixture();
  f.celestial.sunPositionWC.x = 149597870700;
  f.celestial.sunPositionWC.z = f.camera.positionWC.z;
  f.region.update(
    f.camera.frameView,
    f.solar.updateFrame(f.camera.frameView, f.celestial, undefined),
    2560,
    1440
  );
  assert.equal(f.region.radius, 0);
  assert.ok(f.region.center.every(Number.isFinite));
});

it('the envelope grows with the scaled disk and any halo multiplier above one', () => {
  const f = _fixture();
  const view = f.camera.frameView;
  const solar = f.solar.updateFrame(view, f.celestial, undefined);
  f.region.update(view, solar, 2560, 1440);
  const radius = f.region.radius;
  const center = f.region.center;
  const position = center.slice();
  f.region.update(view, solar, 2560, 1440, 0.5);
  assert.equal(f.region.radius, radius);
  f.region.update(view, solar, 2560, 1440, 2);
  assert.equal(f.region.radius, 2 * radius);
  f.solar.configureScale(2);
  f.solar.updateFrame(view, f.celestial, undefined);
  f.region.update(view, solar, 2560, 1440, 2);
  assert.ok(f.region.radius > 4 * radius);
  assert.equal(f.region.center, center);
  assert.deepEqual(f.region.center, position);
});
