import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ProjectionJitter, Matrix4, Cartesian3 } from '@cesium/core';
const original = JSON.parse(
  readFileSync('artifacts/migration/temporalJitter/reference/originalSamples.json', 'utf8')
) as { samples: { phase: number; pixels: number[]; uv: number[] }[] };

/** Independent frozen original implementation generated these exact Float64 eight-phase values. */
test('core ProjectionJitter matches all original eight sample and UV values exactly', () => {
  const jitter = new ProjectionJitter({ width: 640, height: 360 });
  for (const sample of original.samples) {
    assert.equal(jitter.index, sample.phase);
    jitter.prepare(Matrix4.IDENTITY, Matrix4.IDENTITY);
    assert.deepEqual(Array.from(jitter.pixels), sample.pixels);
    assert.deepEqual(Array.from(jitter.uv), sample.uv);
    jitter.advance();
  }
  assert.equal(jitter.index, 0);
});
/** Generic clip-matrix application supports a caller-owned result and a genuine in-place alias. */
test('core ProjectionJitter clip application equals independent Matrix4 multiplication', () => {
  const jitter = new ProjectionJitter({ width: 640, height: 360 });
  const source = Matrix4.fromArray([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const original = Matrix4.clone(source);
  const out = new Matrix4();
  jitter.prepare(Matrix4.IDENTITY, Matrix4.IDENTITY);
  const translation = Matrix4.fromTranslation(new Cartesian3(2 * jitter.uv[0]!, -2 * jitter.uv[1]!, 0));
  const expected = Matrix4.multiply(translation, source, new Matrix4());
  assert.equal(jitter.applyToClipMatrix(source, out), out);
  assert.ok(Matrix4.equalsEpsilon(out, expected, 1e-12));
  assert.ok(Matrix4.equals(source, original));
  jitter.applyToClipMatrix(source, source);
  assert.ok(Matrix4.equalsEpsilon(source, expected, 1e-12));
});
/** Inverse clip translation is right-multiplied and remains safe when input and output alias. */
test('core ProjectionJitter inverse application equals independent Matrix4 multiplication', () => {
  const jitter = new ProjectionJitter({ width: 640, height: 360 });
  const source = Matrix4.fromArray([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
  const out = new Matrix4();
  jitter.prepare(Matrix4.IDENTITY, Matrix4.IDENTITY);
  const translation = Matrix4.fromTranslation(new Cartesian3(-2 * jitter.uv[0]!, 2 * jitter.uv[1]!, 0));
  const expected = Matrix4.multiply(source, translation, new Matrix4());
  jitter.applyToInverseClipMatrix(source, out);
  assert.ok(Matrix4.equalsEpsilon(out, expected, 1e-12));
  jitter.applyToInverseClipMatrix(source, source);
  assert.ok(Matrix4.equalsEpsilon(source, expected, 1e-12));
});
/** Only new external extent construction validates dimensions; repeated mathematical preparation consumes admitted matrices. */
test('core ProjectionJitter rejects invalid pixel extents at creation', () => {
  for (const extent of [
    { width: 0, height: 1 },
    { width: 1, height: 0 },
    { width: Infinity, height: 1 },
    { width: 1.5, height: 1 },
    { width: 1, height: NaN },
  ]) {
    assert.throws(() => new ProjectionJitter(extent), RangeError);
  }
});
/** New computations share original constructors and retained Float64 workspaces. */
test('core ProjectionJitter retains original Matrix4 identities and stable arrays', () => {
  const jitter = new ProjectionJitter({ width: 640, height: 360 });
  const projection = jitter.projection;
  const inverse = jitter.inverseProjection;
  const uv = jitter.uv;
  const pixels = jitter.pixels;
  assert.ok(projection instanceof Matrix4);
  assert.ok(inverse instanceof Matrix4);
  assert.ok(uv instanceof Float64Array);
  for (let i = 0; i < 24; i++) {
    jitter.prepare(Matrix4.IDENTITY, Matrix4.IDENTITY);
    jitter.advance();
  }
  assert.equal(jitter.projection, projection);
  assert.equal(jitter.inverseProjection, inverse);
  assert.equal(jitter.uv, uv);
  assert.equal(jitter.pixels, pixels);
  jitter.reset();
  assert.equal(jitter.index, 0);
});
