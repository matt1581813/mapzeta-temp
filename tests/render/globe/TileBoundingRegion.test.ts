import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import { Cartesian3, Cartographic, Ellipsoid, Plane, Rectangle } from '@cesium/core';
import { TileBoundingRegion } from '../../../src/render/features/globe/TileBoundingRegion.js';

interface Case {
  rectangle: [number, number, number, number];
  min: number;
  max: number;
  boxCenter: number[];
  halfAxes: number[];
  sphereRadius: number;
  samples: { position: [number, number, number]; cartographic: [number, number, number]; distance: number }[];
}
const oracle = JSON.parse(readFileSync('tests/fixtures/quadtree/nativeBounds.json', 'utf8')) as {
  configurations: Case[];
};
for (const [index, c] of oracle.configurations.entries()) {
  it(`matches original geographic/OBB bounds and camera distances for region ${index}`, () => {
    const r = new TileBoundingRegion({
      rectangle: new Rectangle(...c.rectangle),
      minimumHeight: c.min,
      maximumHeight: c.max,
    });
    for (let i = 0; i < 9; i++) {
      assert.ok(Math.abs(r.boundingVolume.halfAxes[i]! - c.halfAxes[i]!) < 1e-6);
    }
    assert.ok(Cartesian3.distance(r.boundingVolume.center, new Cartesian3(...c.boxCenter)) < 1e-6);
    assert.ok(Math.abs(r.boundingSphere.radius - c.sphereRadius) < 1e-6);
    for (const sample of c.samples) {
      const position = new Cartesian3(...sample.position);
      const cartographic = new Cartographic(...sample.cartographic);
      assert.ok(
        Math.abs(r.distanceToCamera(position, cartographic) - sample.distance) < 1e-6,
        `${r.distanceToCamera(position, cartographic)} vs ${sample.distance}`
      );
    }
    assert.equal(r.intersectPlane(new Plane(Cartesian3.UNIT_X, 1e9)), 1);
    assert.equal(r.intersectPlane(new Plane(Cartesian3.UNIT_X, -1e9)), -1);
  });
}
it('keeps immutable prepared region geometry when the caller changes its rectangle', () => {
  const rectangle = new Rectangle(0, 0, 0.1, 0.1);
  const r = new TileBoundingRegion({ rectangle });
  const volume = r.boundingVolume;
  rectangle.east = 1;
  assert.equal(r.rectangle.east, 0.1);
  assert.equal(r.boundingVolume, volume);
  assert.throws(() => new TileBoundingRegion(undefined as never));
});

for (const rectangle of [
  new Rectangle(-0.7, 0.4, 1.2, 1.5),
  new Rectangle(2.7, -1.4, -2.7, 0.3),
  new Rectangle(-Math.PI, -Math.PI / 2, 0, Math.PI / 2),
]) {
  it(`conservatively encloses the already-admitted triaxial surface ${rectangle.west}/${rectangle.south}`, () => {
    const ellipsoid = new Ellipsoid(3, 2, 1);
    const region = new TileBoundingRegion({ rectangle, ellipsoid });
    const p = new Cartesian3();
    const c = new Cartographic();
    const east = rectangle.west + rectangle.width;
    for (let x = 0; x <= 36; x++) {
      for (let y = 0; y <= 18; y++) {
        c.longitude = rectangle.west + ((east - rectangle.west) * x) / 36;
        c.latitude = rectangle.south + ((rectangle.north - rectangle.south) * y) / 18;
        ellipsoid.cartographicToCartesian(c, p);
        assert.ok(
          region.boundingVolume.distanceSquaredTo(p) < 1e-20,
          'valid ellipsoid surface must not be outside the culling volume'
        );
      }
    }
  });
}
