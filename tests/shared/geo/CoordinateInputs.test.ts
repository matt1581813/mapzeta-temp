import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Cartesian3,
  Cartographic,
  Ellipsoid,
  GeographicProjection,
  Matrix4,
  Transforms,
  WebMercatorProjection,
} from '../../../src/index.js';

/** Fixed EPSG:3857 reference, metres on the WGS84 auxiliary sphere; height is independent of horizontal projection. */
test('projects longitude latitude to known Web Mercator metres', () => {
  const projection = new WebMercatorProjection();
  const point = projection.project(Cartographic.fromDegrees(120, 30, 123.5));
  assert.ok(Math.abs(point.x - 13358338.895192828) < 1e-7);
  assert.ok(Math.abs(point.y - 3503549.8435043753) < 1e-7);
  assert.equal(point.z, 123.5);
  assert.equal(projection.ellipsoid, Ellipsoid.WGS84);
});
/** Both public input forms produce the same geographic model frame, including its ellipsoid height. */
test('places a fixed Web Mercator position in the same ECEF ENU frame as degrees', () => {
  const coordinate = new WebMercatorProjection().unproject(
    new Cartesian3(13358338.895192828, 3503549.8435043753, 123.5)
  );
  const fromMercator = Ellipsoid.WGS84.cartographicToCartesian(coordinate);
  const fromDegrees = Cartesian3.fromDegrees(120, 30, 123.5);
  const projectedMatrix = Transforms.eastNorthUpToFixedFrame(fromMercator);
  const degreeMatrix = Transforms.eastNorthUpToFixedFrame(fromDegrees);
  assert.equal(coordinate.height, 123.5);
  assert.ok(Cartesian3.distance(fromMercator, fromDegrees) < 1e-6);
  assert.ok(Matrix4.equalsEpsilon(projectedMatrix, degreeMatrix, 1e-6));
});
/** Native result parameters allow repeated calculations without allocating fresh coordinate containers. */
test('reuses explicit project unproject and ECEF result storage', () => {
  const projection = new WebMercatorProjection();
  const cartographic = Cartographic.fromDegrees(-75, 40, -25);
  const projected = new Cartesian3();
  const restored = new Cartographic();
  const position = new Cartesian3();
  assert.equal(projection.project(cartographic, projected), projected);
  assert.equal(projection.unproject(projected, restored), restored);
  assert.equal(Ellipsoid.WGS84.cartographicToCartesian(restored, position), position);
  assert.ok(Math.abs(restored.longitude - cartographic.longitude) < 1e-14);
  assert.ok(Math.abs(restored.latitude - cartographic.latitude) < 1e-14);
  assert.equal(restored.height, -25);
});
/** The native square Web Mercator cutoff and antimeridian remain explicit; geographic poles are not misrepresented as covered Mercator tiles. */
test('retains native Web Mercator antimeridian and maximum latitude', () => {
  const projection = new WebMercatorProjection();
  const east = projection.project(Cartographic.fromDegrees(180, 90, 4));
  const west = projection.project(Cartographic.fromDegrees(-180, -90, -4));
  assert.ok(Math.abs(east.x - 20037508.342789244) < 1e-7);
  assert.ok(Math.abs(east.y - 20037508.342789244) < 1e-7);
  assert.ok(Math.abs(west.x + 20037508.342789244) < 1e-7);
  assert.ok(Math.abs(west.y + 20037508.342789244) < 1e-7);
  assert.ok(Math.abs(WebMercatorProjection.MaximumLatitude - 1.4844222297453324) < 1e-15);
  assert.equal(east.z, 4);
  assert.equal(west.z, -4);
});
/** Cesium GeographicProjection has metre outputs; the degree input helper and radian Cartographic representation stay distinct. */
test('keeps geographic projection metre units separate from degree coordinates', () => {
  const projection = new GeographicProjection();
  const geographic = Cartographic.fromDegrees(90, 30, 7);
  const point = projection.project(geographic);
  const restored = projection.unproject(point);
  assert.ok(Math.abs(point.x - 10018754.171394622) < 1e-7);
  assert.ok(Math.abs(point.y - 3339584.723798207) < 1e-7);
  assert.ok(Math.abs(restored.longitude - Math.PI / 2) < 1e-15);
  assert.ok(Math.abs(restored.latitude - Math.PI / 6) < 1e-15);
  assert.equal(restored.height, 7);
});
