import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

/** Evaluate actual coordinate classes against every retained jitter phase; no GPU or product mutation. */
async function main() {
  const config = JSON.parse(await readFile('tools/cloudShadowStability/config.json', 'utf8'));
  const source = `
import { Cartesian3, Ellipsoid, Matrix4 } from '@cesium/core';
import { Camera } from './src/render/scene/Camera.ts';
import { TemporalJitter } from './src/render/features/temporalReconstruction/TemporalJitter.ts';
import { captureCloudParameters } from './src/render/features/volume/clouds/CloudParameters.ts';
import { CloudFrameCoordinates } from './src/render/features/volume/clouds/CloudFrameCoordinates.ts';
import { CloudShadowCoordinates, captureCloudShadowConfiguration } from './src/render/features/volume/clouds/CloudShadowCoordinates.ts';

export function run(config) {
  const rows = [];
  const parameters = captureCloudParameters();
  const vector = new Cartesian3();
  const light = {
    revision: 1, solar: false, direction: [.2242703391677732, .8929558593112737, -.3902981530717727],
    color: [1, 1, 1], illuminanceLux: 100000, moonDirection: [0, 1, 0],
    moonColor: [1, 1, 1], moonIlluminanceLux: 1, moonPosition: [0, 0, 0],
  };
  for (const [width, height] of config.extents) {
    for (const orthographic of [false, true]) {
      for (const rotated of [false, true]) {
        for (const resolution of config.resolutions) {
          for (const fov of config.fovs) {
            const camera = new Camera(width, height, { projection: orthographic
              ? { kind: 'orthographic', width: 10000, near: 1, far: config.shadowRangeECMeters }
              : { kind: 'perspective', fov, near: 1, far: config.shadowRangeECMeters } });
            camera.setView({ destination: new Cartesian3(6378137 + 1600, 0, 0), orientation: rotated
              ? { heading: 1.1, pitch: -.7, roll: .8 }
              : { direction: new Cartesian3(-.12, .99, .05), up: new Cartesian3(1, 0, 0) } });
            const coordinates = new CloudFrameCoordinates();
            coordinates.configure(Ellipsoid.WGS84.radii, config.radius, parameters);
            coordinates.update(camera.frameView);
            const options = captureCloudShadowConfiguration({ resolution });
            const stable = new CloudShadowCoordinates(options, config.radius, Ellipsoid.WGS84.radii, parameters.packed[74]);
            const original = new CloudShadowCoordinates(options, config.radius, Ellipsoid.WGS84.radii, parameters.packed[74]);
            const raster = new CloudShadowCoordinates(options, config.radius, Ellipsoid.WGS84.radii, parameters.packed[74]);
            // A-stage input envelope only: actual CSM class performs all unprojection, splits, mapping and snapping.
            const inverseProjection = Matrix4.clone(camera.frameView.inverseProjection);
            for (let row = 0; row < 4; row++) {
              inverseProjection[row] *= 1 + 1 / width;
              inverseProjection[4 + row] *= 1 + 1 / height;
            }
            stable.update({ ...camera.frameView, inverseProjection }, light, coordinates);
            original.update(camera.frameView, light, coordinates);
            const jitter = new TemporalJitter({ width, height });
            let rasterMinimumMargin = Infinity;
            let envelopeMinimumMargin = Infinity;
            let originalMinimumMargin = Infinity;
            let outsideRasterCorners = 0;
            let outsideEnvelopeCorners = 0;
            const phases = [];
            for (let phase = 0; phase < 8; phase++) {
              const view = jitter.prepare(camera.frameView);
              coordinates.update(view);
              raster.update(view, light, coordinates);
              phases.push([...jitter.pixels]);
              for (let lightIndex = 0; lightIndex < 2; lightIndex++) {
                for (let cascade = 0; cascade < options.cascadeCount; cascade++) {
                  const matrix = Matrix4.fromArray(stable.values.matrices[lightIndex * 4 + cascade]);
                  const originalMatrix = Matrix4.fromArray(original.values.matrices[lightIndex * 4 + cascade]);
                  for (const corner of raster.cascadeCorners[cascade]) {
                    Matrix4.multiplyByPoint(matrix, corner, vector);
                    const margin = 1 - Math.max(Math.abs(vector.x), Math.abs(vector.y));
                    rasterMinimumMargin = Math.min(rasterMinimumMargin, margin);
                    outsideRasterCorners += Number(margin < -1e-10);
                    Matrix4.multiplyByPoint(originalMatrix, corner, vector);
                    originalMinimumMargin = Math.min(originalMinimumMargin, 1 - Math.max(Math.abs(vector.x), Math.abs(vector.y)));
                  }
                  if (phase === 0) {
                    for (const corner of stable.cascadeCorners[cascade]) {
                      Matrix4.multiplyByPoint(matrix, corner, vector);
                      const margin = 1 - Math.max(Math.abs(vector.x), Math.abs(vector.y));
                      envelopeMinimumMargin = Math.min(envelopeMinimumMargin, margin);
                      outsideEnvelopeCorners += Number(margin < -1e-10);
                    }
                  }
                }
              }
              jitter.commit();
            }
            rows.push({ width, height, orthographic, rotated, resolution, fov, phases,
              rasterMinimumMargin, envelopeMinimumMargin, originalMinimumMargin, outsideRasterCorners, outsideEnvelopeCorners });
          }
        }
      }
    }
  }
  return rows;
}`;
  const built = await build({ stdin: { contents: source, resolveDir: process.cwd(), sourcefile: 'cloudShadowCoverage.mjs' }, bundle: true, format: 'esm', platform: 'node', write: false, metafile: true, loader: { '.wgsl': 'text' } });
  const module = await import('data:text/javascript;base64,' + Buffer.from(built.outputFiles[0].text).toString('base64'));
  const rows = module.run(config);
  const inputs = [];
  for (const name of Object.keys(built.metafile.inputs)) {
    if (name === 'cloudShadowCoverage.mjs') continue;
    inputs.push({ path: name, sha256: createHash('sha256').update(await readFile(name)).digest('hex') });
  }
  const report = { createdAt: new Date().toISOString(), scope: 'A-stage actual CSM geometry with proposed fixed clip envelope and original unexpanded input control; no product changes/GPU. Includes existing low-resolution snapping edges.', scriptSha256: createHash('sha256').update(await readFile('tools/cloudShadowStability/coverage.mjs')).digest('hex'), config, inputs, rows };
  await writeFile(config.taskDirectory + '/coverageComparison.json', JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ cases: rows.length, byResolution: config.resolutions.map(resolution => ({ resolution, cases: rows.filter(row => row.resolution === resolution).length, outsideOriginal: rows.filter(row => row.resolution === resolution && row.originalMinimumMargin < -1e-10).length, outsideEnvelope: rows.filter(row => row.resolution === resolution && row.outsideRasterCorners).length, minimumRasterMargin: Math.min(...rows.filter(row => row.resolution === resolution).map(row => row.rasterMinimumMargin)) })) }));
}

await main();
