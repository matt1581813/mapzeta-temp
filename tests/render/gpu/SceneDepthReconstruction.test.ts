import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  Cartesian3,
  Cartesian4,
  Matrix4,
  OrthographicOffCenterFrustum,
  PerspectiveOffCenterFrustum,
} from '@cesium/core';
import { ViewDepthState } from '../../../src/render/scene/ViewDepthState.js';
import { sceneDepthReconstructionLibrary } from '../../../src/render/gpu/shaderLibrary/sceneDepthReconstruction.js';
import { createShaderSource } from '../../../src/render/gpu/shaders/ShaderSource.js';

test('preserves the frozen reconstruction source with the MapZeta function name', async () => {
  const library = sceneDepthReconstructionLibrary;
  assert.ok(Object.isFrozen(library));
  assert.ok(Object.isFrozen(library.dependencies));
  const original = readFileSync('artifacts/migration/sceneDepthInputs/reference/originalReconstruction.wgsl', 'utf8');
  assert.equal(library.code, original.replace(/^fn [a-z]+_reconstructSceneDepth\(/m, 'fn MZ_reconstructSceneDepth('));
  assert.ok(library.code.includes('!covered'));
  assert.ok(library.code.includes('homogeneous.w == 0.0'));
  assert.equal(library.code.includes('log2'), false);
  const input = {
    id: 'depth/reconstruction-consumer',
    stage: 'compute',
    code: library.code + '\n@compute @workgroup_size(1) fn main() {}',
    entryPoints: ['main'],
  };
  const a = await createShaderSource(input);
  const b = await createShaderSource(input);
  assert.match(a.key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(a.key, b.key);
  assert.ok(Object.isFrozen(a));
});
/** Original independent frustum-ray equations preserve all four UV corners/samples and six distances at 1e-6 precision. */
test('reconstructs off-centre perspective against independent frustum rays', () => {
  const frustum = new PerspectiveOffCenterFrustum({
    left: -2,
    right: 3,
    bottom: -1,
    top: 4,
    near: 1,
    far: 1e9,
  });
  const state = new ViewDepthState();
  const snapshot = state.prepare({
    frustum,
    viewport: { x: 31, y: 79, width: 1200, height: 700 },
    viewMatrix: Matrix4.IDENTITY,
  });
  for (const [u, v] of [
    [0, 0],
    [1, 1],
    [0.5, 0.5],
    [0.13, 0.87],
  ]) {
    for (const distance of [1, 100, 1000, 1e5, 2e6, 42e6]) {
      const point = Matrix4.multiplyByVector(
        snapshot.inverseProjection,
        new Cartesian4(2 * u! - 1, 1 - 2 * v!, 1 / distance, 1),
        new Cartesian4()
      );
      assert.ok(Math.abs(point.x / point.w - (-2 + u! * 5) * distance) < 0.5e-6);
      assert.ok(Math.abs(point.y / point.w - (4 - v! * 5) * distance) < 0.5e-6);
      assert.ok(Math.abs(point.z / point.w + distance) < 0.5e-6);
    }
  }
});
/** Original finite orthographic far=0 remains a valid covered point; perspective infinity is homogeneous w=0. */
test('distinguishes infinite perspective from finite orthographic far plane', () => {
  const state = new ViewDepthState();
  const viewport = { x: 0, y: 0, width: 200, height: 100 };
  const options = { left: -1, right: 1, bottom: -1, top: 1, near: 1, far: 1000 };
  const perspective = state.prepare({
    frustum: new PerspectiveOffCenterFrustum(options),
    viewport,
    viewMatrix: Matrix4.IDENTITY,
  });
  const clip = new Cartesian4(0, 0, 0, 1);
  const a = Matrix4.multiplyByVector(perspective.inverseProjection, clip, new Cartesian4());
  assert.equal(a.w, 0);
  const orthographic = state.prepare({
    frustum: new OrthographicOffCenterFrustum(options),
    viewport,
    viewMatrix: Matrix4.IDENTITY,
  });
  const b = Matrix4.multiplyByVector(orthographic.inverseProjection, clip, new Cartesian4());
  assert.equal(b.w, 1);
  assert.ok(Math.abs(b.z + 1000) < 0.5e-10);
});
/** Original large ECEF translation and physical resize do not change the depth projection itself. */
test('preserves projection across viewport and large ECEF view translations', () => {
  const state = new ViewDepthState();
  const frustum = new PerspectiveOffCenterFrustum({
    left: -1,
    right: 1,
    bottom: -1,
    top: 1,
    near: 1,
    far: 1e9,
  });
  const viewport = { x: 0, y: 0, width: 800, height: 400 };
  const a = state.prepare({ frustum, viewport, viewMatrix: Matrix4.IDENTITY });
  const view = Matrix4.setTranslation(Matrix4.IDENTITY, new Cartesian3(6378137, -42164000, 0), new Matrix4());
  const b = state.prepare({ frustum, viewport: { ...viewport, width: 1600 }, viewMatrix: view });
  assert.equal(b.projection, a.projection);
  assert.equal(b.inverseProjection, a.inverseProjection);
  assert.equal(b.viewMatrix[13], -42164000);
});
