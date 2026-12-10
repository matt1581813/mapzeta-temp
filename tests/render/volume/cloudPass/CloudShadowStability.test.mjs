import test from 'node:test';
import assert from 'node:assert/strict';
import { Cartesian3, Ellipsoid, Matrix4 } from '@cesium/core';
import { Camera } from '../../../../src/render/scene/Camera.ts';
import { TemporalJitter } from '../../../../src/render/features/temporalReconstruction/TemporalJitter.ts';
import { captureCloudParameters } from '../../../../src/render/features/volume/clouds/CloudParameters.ts';
import { captureCloudRadianceParameters } from '../../../../src/render/features/volume/clouds/CloudRadianceParameters.ts';
import { CloudFrameCoordinates } from '../../../../src/render/features/volume/clouds/CloudFrameCoordinates.ts';
import {
  CloudShadowCoordinates,
  captureCloudShadowConfiguration,
} from '../../../../src/render/features/volume/clouds/CloudShadowCoordinates.ts';
import { CloudScenePass } from '../../../../src/render/features/volume/clouds/CloudScenePass.ts';

const radius = 6360000;
const parameters = captureCloudParameters();
const light = {
  revision: 1,
  solar: false,
  direction: [0.2242703391677732, 0.8929558593112737, -0.3902981530717727],
  color: [1, 1, 1],
  illuminanceLux: 100000,
  moonDirection: [0, 1, 0],
  moonColor: [1, 1, 1],
  moonIlluminanceLux: 1,
  moonPosition: [0, 0, 0],
};

/** Keep actual Camera/CSM math; tests replace only native resource uploads and encoders. */
function fixture(
  width = 2560,
  height = 1440,
  orthographic = false,
  resolution = 512,
  fov = Math.PI / 3,
  rotated = false
) {
  const camera = new Camera(width, height, {
    projection: orthographic
      ? { kind: 'orthographic', width: 10000, near: 1, far: 400000 }
      : { kind: 'perspective', fov, near: 1, far: 400000 },
  });
  camera.setView({
    destination: new Cartesian3(6378137 + 1600, 0, 0),
    orientation: rotated
      ? { heading: 1.1, pitch: -0.7, roll: 0.8 }
      : { direction: new Cartesian3(-0.12, 0.99, 0.05), up: new Cartesian3(1, 0, 0) },
  });
  const coordinates = new CloudFrameCoordinates();
  coordinates.configure(Ellipsoid.WGS84.radii, radius, parameters);
  coordinates.update(camera.frameView);
  const options = captureCloudShadowConfiguration({ resolution });
  const shadow = new CloudShadowCoordinates(options, radius, Ellipsoid.WGS84.radii, parameters.packed[74]);
  return { camera, coordinates, shadow, options };
}

test('stable half-pixel envelope covers all raster and envelope cascade corners after snapping', () => {
  const vector = new Cartesian3();
  let cases = 0;
  let checkedCorners = 0;
  let minimumMargin = Infinity;
  const unconstrainedOutsideCascades = { 1: 0, 2: 0, 512: 0 };
  for (const [width, height] of [
    [2560, 1440],
    [17, 13],
    [1, 1],
    [512, 2048],
  ]) {
    for (const orthographic of [false, true]) {
      for (const rotated of [false, true]) {
        for (const resolution of [512, 2, 1]) {
          for (const fov of [Math.PI / 3, 2.8]) {
            const f = fixture(width, height, orthographic, resolution, fov, rotated);
            f.shadow.configureRasterCoverage(width, height, true);
            f.shadow.update(f.camera.frameView, light, f.coordinates);
            const raster = new CloudShadowCoordinates(
              f.options,
              radius,
              Ellipsoid.WGS84.radii,
              parameters.packed[74]
            );
            const inverseProjection = Matrix4.clone(f.camera.frameView.inverseProjection);
            for (let row = 0; row < 4; row++) {
              inverseProjection[row] *= 1 + 1 / width;
              inverseProjection[4 + row] *= 1 + 1 / height;
            }
            // The real class with temporal mode off provides the original unconstrained snapping control.
            raster.update({ ...f.camera.frameView, inverseProjection }, light, f.coordinates);
            for (let source = 0; source < 2; source++) {
              for (let cascade = 0; cascade < 3; cascade++) {
                const matrix = Matrix4.fromArray(raster.values.matrices[source * 4 + cascade]);
                const outside = raster.cascadeCorners[cascade].some((corner) => {
                  Matrix4.multiplyByPoint(matrix, corner, vector);
                  return Math.max(Math.abs(vector.x), Math.abs(vector.y)) > 1 + 1e-10;
                });
                unconstrainedOutsideCascades[resolution] += Number(outside);
              }
            }
            const jitter = new TemporalJitter({ width, height });
            for (let phase = 0; phase < 8; phase++) {
              const view = jitter.prepare(f.camera.frameView);
              f.coordinates.update(view);
              raster.update(view, light, f.coordinates);
              assert.equal(f.shadow.update(f.camera.frameView, light, f.coordinates), 0);
              for (let source = 0; source < 2; source++) {
                for (let cascade = 0; cascade < 3; cascade++) {
                  const matrix = Matrix4.fromArray(f.shadow.values.matrices[source * 4 + cascade]);
                  for (const corners of [raster.cascadeCorners[cascade], f.shadow.cascadeCorners[cascade]]) {
                    for (const corner of corners) {
                      Matrix4.multiplyByPoint(matrix, corner, vector);
                      const margin = 1 - Math.max(Math.abs(vector.x), Math.abs(vector.y));
                      minimumMargin = Math.min(minimumMargin, margin);
                      assert.ok(
                        margin >= -1e-10,
                        JSON.stringify({
                          width,
                          height,
                          orthographic,
                          rotated,
                          resolution,
                          fov,
                          phase,
                          source,
                          cascade,
                          margin,
                        })
                      );
                      checkedCorners++;
                    }
                  }
                }
              }
              jitter.commit();
            }
            cases++;
          }
        }
      }
    }
  }
  assert.equal(unconstrainedOutsideCascades[512], 0);
  assert.ok(unconstrainedOutsideCascades[1] > 0 && unconstrainedOutsideCascades[2] > 0);
  console.log(
    'SHADOW_COVERAGE ' +
      JSON.stringify({ cases, checkedCorners, minimumMargin, unconstrainedOutsideCascades })
  );
});

test('stable shadow revisions preserve every real Camera, extent and light transition', () => {
  for (const orthographic of [false, true]) {
    const f = fixture(2560, 1440, orthographic);
    f.shadow.configureRasterCoverage(2560, 1440, true);
    const update = (currentLight = light) => {
      f.coordinates.update(f.camera.frameView);
      return f.shadow.update(f.camera.frameView, currentLight, f.coordinates);
    };
    assert.equal(update(), 3);
    const revision = f.shadow.producerRevision;
    const jitter = new TemporalJitter({ width: 2560, height: 1440 });
    for (let phase = 0; phase < 32; phase++) {
      f.coordinates.update(jitter.prepare(f.camera.frameView));
      assert.equal(f.shadow.update(f.camera.frameView, light, f.coordinates), 0);
      jitter.commit();
    }
    assert.equal(f.shadow.producerRevision, revision);
    assert.equal(update({ ...light, illuminanceLux: 1 }), 0);
    f.camera.setView({ destination: new Cartesian3(6378137 + 1600, 4000, 0) });
    assert.equal(update(), 3);
    f.camera.setView({ orientation: { heading: 0.8, pitch: -0.4, roll: 0.1 } });
    assert.equal(update(), 3);
    f.camera.setProjection(
      orthographic
        ? { kind: 'orthographic', width: 10000.001, near: 1, far: 400000 }
        : { kind: 'perspective', fov: Math.PI / 3 + 1e-8, near: 1, far: 400000 }
    );
    assert.equal(update(), 3);
    f.camera.setProjection(
      orthographic
        ? { kind: 'orthographic', width: 10000.001, near: 3, far: 200000 }
        : { kind: 'perspective', fov: Math.PI / 3 + 1e-8, near: 3, far: 400000 }
    );
    assert.equal(update(), 3);
    f.camera.resize(1280, 900);
    f.shadow.configureRasterCoverage(1280, 900, true);
    assert.equal(update(), 3);
    assert.equal(update({ ...light, direction: [0, 0, 1] }), 1);
    assert.equal(update({ ...light, moonIlluminanceLux: 0 }), 1);
    f.shadow.configure(parameters.packed[74] + 1000);
    assert.equal(update(), 3);
  }
});

test('surface shadows retain independent world grids and restore every reactivated lunar layer', () => {
  const f = fixture();
  f.shadow.configureRasterCoverage(2560, 1440, true);
  const sun = { ...light, moonIlluminanceLux: 0 };
  const update = (lights) => {
    f.coordinates.update(f.camera.frameView);
    return f.shadow.update(f.camera.frameView, lights, f.coordinates, true);
  };
  assert.equal(update(sun), 1);
  assert.equal(f.shadow.dirtyCascades, 0b111);
  const direction = Cartesian3.clone(f.camera.directionWC);
  const up = Cartesian3.clone(f.camera.upWC);
  const initial = Cartesian3.clone(f.camera.positionWC);
  let partial = 0;
  let reused = 0;
  for (let i = 1; i <= 240; i++) {
    const oldOrigins = f.shadow.nearPlaneCenters.slice(0, 3).map((p) => Cartesian3.clone(p));
    f.camera.setView({
      destination: new Cartesian3(initial.x, initial.y + i * 10, initial.z),
      orientation: { direction, up },
    });
    update(sun);
    const mask = f.shadow.dirtyCascades;
    if (mask && mask !== 7) partial++;
    if (!mask) reused++;
    for (let k = 0; k < 3; k++) {
      if (!(mask & (1 << k))) assert.deepEqual(f.shadow.nearPlaneCenters[k], oldOrigins[k]);
    }
  }
  assert.ok(partial > 0 && reused > 0);
  assert.equal(update(light), 2);
  assert.equal(f.shadow.dirtyCascades, 0b1110000);
  update(sun);
  assert.equal(update(light), 2);
  assert.equal(f.shadow.dirtyCascades, 0b1110000);
});

test('real CloudScene keeps raster loans separate and retries failed shadow transactions', () => {
  const f = fixture();
  const backend = {
    deviceGeneration: 1,
    destroyed: false,
    frameActive: true,
    frameSubmissionSerial: 0,
    device: { queue: { writeBuffer() {} } },
  };
  const captures = [];
  const owner = new CloudScenePass({
    backend,
    parameters,
    radiance: captureCloudRadianceParameters(),
    ellipsoidRadii: Ellipsoid.WGS84.radii,
    textures: { globalMapWidth: 0, hasRegionalSea: false },
    atmosphere: {
      capture(coordinates) {
        captures.push([...coordinates.inverseProjection]);
      },
    },
  });
  owner._resources = { coordinates: {}, shadow: {} };
  owner._globalMapUniform = {};
  owner._writeGlobalMapParameters();
  let nativePasses = 0;
  let failEncode = true;
  owner._shadowPass = {
    capture() {},
    encode() {
      if (failEncode) throw new Error('native encode');
      nativePasses++;
    },
  };
  owner.shadowCoordinates.configureRasterCoverage(2560, 1440, true);
  const jitter = new TemporalJitter({ width: 2560, height: 1440 });
  const begin = () => owner.beginFrame(jitter.prepare(f.camera.frameView), light, f.camera.frameView);
  begin();
  assert.deepEqual(captures.at(-1), Array.from(jitter.prepare(f.camera.frameView).inverseProjection));
  assert.throws(() => owner.encodeShadows({}), /native encode/);
  owner.endFrame();
  assert.equal(owner._dirtyMask, 3);
  failEncode = false;
  begin();
  owner.encodeShadows({});
  owner.endFrame();
  assert.equal(owner._dirtyMask, 3);
  assert.equal(owner.statistics.discardedShadowFrames, 1);
  begin();
  owner.encodeShadows({});
  backend.frameSubmissionSerial++;
  owner.endFrame();
  assert.equal(owner._dirtyMask, 0);
  assert.equal(owner.statistics.acceptedShadowFrames, 1);
  const acceptedPasses = nativePasses;
  const previousRaster = [...owner.coordinates.inverseProjection];
  let rasterChanged = false;
  for (let phase = 0; phase < 16; phase++) {
    jitter.commit();
    begin();
    owner.encodeShadows({});
    backend.frameSubmissionSerial++;
    owner.endFrame();
    rasterChanged ||= owner.coordinates.inverseProjection.some(
      (value, index) => value !== previousRaster[index]
    );
  }
  assert.equal(nativePasses, acceptedPasses);
  assert.equal(rasterChanged, true);
  const density = captureCloudParameters({ coverage: 0.9 });
  owner._resources.cloud = {};
  owner._resources.radiance = {};
  owner._buffers.push({}, {});
  owner._surfaceParameters = {};
  owner.options.atmosphere.lease = { resolved: { parameters: { bottomRadius: radius } } };
  owner.configure(density, owner._radiance);
  begin();
  owner.encodeShadows({});
  backend.frameSubmissionSerial++;
  owner.endFrame();
  assert.equal(nativePasses, acceptedPasses + 1);
});

test('AA off coverage configuration preserves the original coordinates and packed arithmetic', () => {
  const f = fixture();
  f.shadow.update(f.camera.frameView, light, f.coordinates);
  const values = structuredClone(f.shadow.values);
  const bytes = Buffer.from(f.shadow.shadowWriter.bytes);
  const revision = f.shadow.producerRevision;
  f.shadow.configureRasterCoverage(17, 13, false);
  assert.equal(f.shadow.update(f.camera.frameView, light, f.coordinates), 0);
  assert.equal(f.shadow.producerRevision, revision);
  assert.deepEqual(f.shadow.values, values);
  assert.deepEqual(Buffer.from(f.shadow.shadowWriter.bytes), bytes);
});
