import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Cartesian3,
  Cartesian4,
  Ellipsoid,
  FixedFrameTransforms,
  HeadingPitchRoll,
  Matrix3,
  Matrix4,
  Quaternion,
} from '@cesium/core';
import { Transforms } from '../../../src/index.js';

/** An unchanged reference to the pinned core calculator is the complete production adaptation. */
test('reuses the pinned FixedFrameTransforms identity', () => {
  assert.equal(Transforms, FixedFrameTransforms);
});

type Vector = readonly [number, number, number];
type Axes = readonly [Vector, Vector, Vector];

/** Original exact column assertions; native arithmetic may carry signed zero, as Jasmine equality permits. */
function checkColumns(matrix: Matrix4, axes: Axes, origin: Cartesian3): void {
  for (let i = 0; i < 3; i++) {
    const axis = axes[i]!;
    assert.ok(
      Cartesian4.equals(
        Matrix4.getColumn(matrix, i, new Cartesian4()),
        new Cartesian4(axis[0], axis[1], axis[2], 0)
      )
    );
  }
  assert.ok(
    Cartesian4.equals(
      Matrix4.getColumn(matrix, 3, new Cartesian4()),
      new Cartesian4(origin.x, origin.y, origin.z, 1)
    )
  );
}

const cases: {
  name: string;
  transform: typeof FixedFrameTransforms.eastNorthUpToFixedFrame;
  equator: Axes;
  north: Axes;
  south: Axes;
  center: Axes;
}[] = [
  {
    name: 'ENU',
    transform: Transforms.eastNorthUpToFixedFrame,
    equator: [
      [0, 1, 0],
      [0, 0, 1],
      [1, 0, 0],
    ],
    north: [
      [0, 1, 0],
      [-1, 0, 0],
      [0, 0, 1],
    ],
    south: [
      [0, 1, 0],
      [1, 0, 0],
      [0, 0, -1],
    ],
    center: [
      [0, 1, 0],
      [-1, 0, 0],
      [0, 0, 1],
    ],
  },
  {
    name: 'NED',
    transform: Transforms.northEastDownToFixedFrame,
    equator: [
      [0, 0, 1],
      [0, 1, 0],
      [-1, 0, 0],
    ],
    north: [
      [-1, 0, 0],
      [0, 1, 0],
      [0, 0, -1],
    ],
    south: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
    center: [
      [-1, 0, 0],
      [0, 1, 0],
      [0, 0, -1],
    ],
  },
  {
    name: 'NUE',
    transform: Transforms.northUpEastToFixedFrame,
    equator: [
      [0, 0, 1],
      [1, 0, 0],
      [0, 1, 0],
    ],
    north: [
      [-1, 0, 0],
      [0, 0, 1],
      [0, 1, 0],
    ],
    south: [
      [1, 0, 0],
      [0, 0, -1],
      [0, 1, 0],
    ],
    center: [
      [-1, 0, 0],
      [0, 0, 1],
      [0, 1, 0],
    ],
  },
  {
    name: 'NWU',
    transform: Transforms.northWestUpToFixedFrame,
    equator: [
      [0, 0, 1],
      [0, -1, 0],
      [1, 0, 0],
    ],
    north: [
      [-1, 0, 0],
      [0, -1, 0],
      [0, 0, 1],
    ],
    south: [
      [1, 0, 0],
      [0, -1, 0],
      [0, 0, -1],
    ],
    center: [
      [-1, 0, 0],
      [0, -1, 0],
      [0, 0, 1],
    ],
  },
];

for (const fixture of cases) {
  /** Original no-result overload, exact local axes and translation. */
  test(`${fixture.name} works without a result parameter`, () => {
    const origin = new Cartesian3(1, 0, 0);
    checkColumns(fixture.transform(origin, Ellipsoid.UNIT_SPHERE), fixture.equator, origin);
  });
  /** Original caller-owned matrix reuse assertion. */
  test(`${fixture.name} overwrites and returns the supplied result`, () => {
    const origin = new Cartesian3(1, 0, 0);
    const result = new Matrix4(2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2);
    assert.equal(fixture.transform(origin, Ellipsoid.UNIT_SPHERE, result), result);
    checkColumns(result, fixture.equator, origin);
  });
  /** Original north-pole branch and exact result identity. */
  test(`${fixture.name} works at the north pole`, () => {
    const origin = new Cartesian3(0, 0, 1);
    const result = new Matrix4();
    assert.equal(fixture.transform(origin, Ellipsoid.UNIT_SPHERE, result), result);
    checkColumns(result, fixture.north, origin);
  });
  /** Original south-pole branch. */
  test(`${fixture.name} works at the south pole`, () => {
    const origin = new Cartesian3(0, 0, -1);
    checkColumns(fixture.transform(origin, Ellipsoid.UNIT_SPHERE), fixture.south, origin);
  });
  /** Original degenerate-center branch; no replacement orientation is invented by MapZeta. */
  test(`${fixture.name} works at the ellipsoid center`, () => {
    checkColumns(fixture.transform(Cartesian3.ZERO, Ellipsoid.WGS84), fixture.center, Cartesian3.ZERO);
  });
}

for (const reuse of [false, true]) {
  /** Preserve original quaternion-derived HPR orientation and model-matrix translation assertions. */
  test(`HPR preserves the original quaternion reference with result reuse=${reuse}`, () => {
    const origin = new Cartesian3(1, 0, 0);
    const hpr = new HeadingPitchRoll((20 * Math.PI) / 180, (30 * Math.PI) / 180, (40 * Math.PI) / 180);
    const rotation = Matrix3.fromQuaternion(Quaternion.fromHeadingPitchRoll(hpr));
    const result = reuse ? new Matrix4() : undefined;
    const matrix = Transforms.headingPitchRollToFixedFrame(
      origin,
      hpr,
      Ellipsoid.UNIT_SPHERE,
      undefined,
      result
    );
    if (reuse) {
      assert.equal(matrix, result);
    }
    for (let i = 0; i < 3; i++) {
      const expected = Matrix3.getColumn(rotation, i, new Cartesian3());
      const actual = Matrix4.getColumn(matrix, i, new Cartesian4());
      assert.equal(actual.x, expected.z);
      assert.equal(actual.y, expected.x);
      assert.equal(actual.z, expected.y);
    }
    assert.ok(Cartesian4.equals(Matrix4.getColumn(matrix, 3, new Cartesian4()), new Cartesian4(1, 0, 0, 1)));
  });
}

/** Geographic placement uses ellipsoid height in metres; no terrain sampling is implied. */
test('computes a main-thread ellipsoid-height placement matrix without losing ECEF precision', () => {
  const position = Cartesian3.fromDegrees(116.3913, 39.9075, 123.456, Ellipsoid.WGS84);
  const placement = Transforms.eastNorthUpToFixedFrame(position, Ellipsoid.WGS84);
  const translated = Matrix4.getTranslation(placement, new Cartesian3());
  assert.ok(Cartesian3.equals(position, translated));
  assert.ok(Math.abs(Ellipsoid.WGS84.cartesianToCartographic(translated).height - 123.456) < 1e-6);
});
