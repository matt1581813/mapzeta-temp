import { Cartesian3, Cartesian4, Matrix4 } from '@cesium/core';
import { FragmentControls } from './DenoisingControls.mjs';

/** Independent geometric oracle: unproject through the real Camera inverse,
 * construct physical points, then measure their current-eye ray distances.
 * It does not use the shader's coefficient inversion or transported front.
 */
function physicalRay(camera, pixel, width, height) {
  const view = camera.frameView;
  const near = Matrix4.multiplyByVector(view.inverseProjection, new Cartesian4(
    pixel[0] / width * 2 - 1, 1 - pixel[1] / height * 2, 1, 1
  ), new Cartesian4());
  const eye = new Cartesian3(near.x / near.w, near.y / near.w, near.z / near.w);
  return Cartesian3.normalize(Matrix4.multiplyByPointAsVector(view.inverseViewMatrix, eye, eye), eye);
}

function mappedMetresPerWorldMetre(mapping, direction) {
  return Math.hypot(mapping[0] * direction.x, mapping[1] * direction.y, mapping[2] * direction.z);
}

function physicalHistoryDistance(owner, item, pixel, mapping) {
  const width = owner.width, height = owner.height;
  const current = owner.cameras[0], previous = owner.cameras[1];
  const direction = physicalRay(current, [pixel[0] + .5, pixel[1] + .5], width, height);
  const currentScale = mappedMetresPerWorldMetre(mapping, direction);
  const guide = Cartesian3.add(current.positionWC,
    Cartesian3.multiplyByScalar(direction, item.currentFront / currentScale, new Cartesian3()), new Cartesian3());
  const clip = Matrix4.multiplyByVector(previous.frameView.viewProjection,
    new Cartesian4(guide.x, guide.y, guide.z, 1), new Cartesian4());
  const position = [(clip.x / clip.w * .5 + .5) * width - .5,
    (.5 - clip.y / clip.w * .5) * height - .5];
  const base = position.map(Math.floor), fraction = position.map((v, index) => v - base[index]);
  const centroid = new Cartesian3();
  for (let y = 0; y < 2; y++) for (let x = 0; x < 2; x++) {
    const weight = (x ? fraction[0] : 1 - fraction[0]) * (y ? fraction[1] : 1 - fraction[1]);
    const tap = [Math.max(0, Math.min(width - 1, base[0] + x)) + .5,
      Math.max(0, Math.min(height - 1, base[1] + y)) + .5];
    const ray = physicalRay(previous, tap, width, height);
    const previousScale = mappedMetresPerWorldMetre(mapping, ray);
    const point = Cartesian3.add(previous.positionWC,
      Cartesian3.multiplyByScalar(ray, item.historyFront / previousScale, ray), new Cartesian3());
    Cartesian3.add(centroid, Cartesian3.multiplyByScalar(point, weight, point), centroid);
  }
  return Cartesian3.dot(Cartesian3.subtract(centroid, current.positionWC, centroid), direction) * currentScale;
}

/** Finite native group: actual resolve, actual raster jitter, physical points
 * and actual opaque-depth/target-ray repair, with external analytic texels.
 */
export async function runMotionReconstructionControls(b, runtime, capture, factor = 'background') {
  const scene = runtime._environment._current.clouds.pass;
  // Derive the metric independently from the actual admitted atmosphere and
  // ellipsoid configuration, not from shader output or the packed B rows.
  const radius = scene.options.atmosphere.lease.resolved.parameters.bottomRadius;
  const ellipsoid = scene.options.ellipsoidRadii;
  const radii = [ellipsoid.x, ellipsoid.y, ellipsoid.z];
  const sceneGeometry = { radius, radii, mapping: radii.map(value => radius / value) };
  const owner = await FragmentControls.create(b, scene, { width: 17, height: 13 });
  const rows = [];
  let reference;
  try {
    const probes = [[0, 0], [3, 3], [6, 5], [15, 11], [16, 12]];
    for (let phase = 0; phase < 16; phase++) for (const jitterIndex of [0, 3]) {
      for (const rejection of ['first', 'outside']) {
        const row = await owner.frame(capture, {
          name: `gradient-${phase}-jitter${jitterIndex}-${rejection}`, phase, jitterIndex,
          projection: 'perspective', currentPattern: 3, probes,
          invalidate: rejection === 'first', outside: rejection === 'outside',
        });
        for (let index = 0; index < probes.length; index++) {
          const actual = row['probe' + index];
          const expected = probes[index].map((value, axis) => {
            const extent = axis === 0 ? row.width : row.height;
            const first = row.offset[axis] + .5;
            const last = Math.min((Math.ceil(extent / 4) - 1) * 4 + row.offset[axis], extent - 1) + .5;
            return (Math.max(first, Math.min(last, value + .5)) - row.jitterPixels[axis]) / extent;
          });
          if (actual.color.slice(0, 2).some((value, axis) => Math.abs(value - expected[axis]) > 2e-5))
            throw new Error(row.name + ': analytic raster gradient mismatch ' + JSON.stringify({ row, index, expected }));
          const fresh = probes[index].every((value, axis) =>
            Math.min(Math.floor(value / 4) * 4 + row.offset[axis], (axis ? row.height : row.width) - 1) === value);
          if (actual.count !== (fresh ? 1 : 0)) throw new Error(row.name + ': spatial reconstruction fabricated confidence');
        }
        rows.push(row);
      }
    }
    const impulse = await owner.frame(capture, {
      name: 'phase-zero-impulse-preserves-position', phase: 0, currentPattern: 4,
      projection: 'perspective', invalidate: true, probes: [[4, 4], [5, 5], [8, 4], [0, 0]],
    });
    for (const [index, expected] of [1, .5625, 0, 0].entries()) {
      if (Math.abs(impulse['probe' + index].color[0] - expected) > 2e-6)
        throw new Error('Analytic impulse moved with fallback ' + JSON.stringify(impulse));
    }
    rows.push(impulse);
    if (factor === 'spatial') return { status: 'passed', factor, cases: rows.length, rows };

    for (const [name, translation, yaw, mapping] of [
      ['same-eye', [0, 0, 0], 0], ['axial-translation', [0, 0, 100], 0],
      ['oblique-translation', [30, 0, 40], 0], ['translation-and-rotation', [-25, 15, 20], .05],
      ['identity-metric-oblique', [30, 0, 40], .02, [1, 1, 1]],
      ['anisotropic-metric-oblique', [30, 15, 40], .02, [.5, 2, 1]],
    ]) {
      const item = { name: 'paired-front-' + name, phase: 0, projection: 'perspective',
        checker: false, currentColor: 2, historyColor: 2, currentFront: 2000, historyFront: 1000,
        translation, yaw, mapping, targetPixel: mapping ? [10, 6] : [8, 6] };
      const row = await owner.frame(capture, item);
      const metric = mapping ?? sceneGeometry.mapping;
      if (row.actualMapping.some((value, index) => value !== Math.fround(metric[index])))
        throw new Error(item.name + ': actual metric differs from independent Scene configuration ' + JSON.stringify({ row, sceneGeometry, metric }));
      const expected = physicalHistoryDistance(owner, item, row.targetPixel, metric);
      if (row.target.diagnostic[0] !== 3 || Math.abs(row.target.front - expected) > .05)
        throw new Error(item.name + ': transported physical history point mismatch ' + JSON.stringify({ row, expected }));
      if (Math.abs(row.fresh.front - item.currentFront) > .01)
        throw new Error(item.name + ': fresh representative contract changed');
      rows.push({ ...row, sceneGeometry, expectedMetric: metric, expectedPhysicalFront: expected });
    }
    if (factor === 'paired') return { status: 'passed', factor, cases: rows.length, rows };

    const clear = await owner.frame(capture, {
      name: 'translated-directional-transparent-history', phase: 0, projection: 'perspective',
      translation: [50, 0, 0], currentPattern: 2, currentColor: 1,
      historyColor: 0, historyOpacity: 0, historyFront: -1, targetPixel: [8, 6],
    });
    if (clear.target.diagnostic[0] !== 3 || clear.target.front !== -1 || clear.target.color.some(value => value !== 0))
      throw new Error('Complete transparent direction lost on translation ' + JSON.stringify(clear));
    rows.push(clear);
    const revealed = await owner.frame(capture, {
      name: 'new-cloud-fresh-observation-replaces-transparent-history', phase: 0, projection: 'perspective',
      translation: [50, 0, 0], checker: false, currentColor: 1, currentFront: 1000,
    }, false);
    if (revealed.fresh.color[0] !== 1 || revealed.fresh.color[3] !== .5 || revealed.fresh.count < 1 || revealed.fresh.front !== 1000)
      throw new Error('Transparent history delayed a newly observed cloud ' + JSON.stringify(revealed));
    rows.push(revealed);

    // Use the real Scene camera/cloud shell, real thin geometry and the
    // production repair kernel. Phase zero matches the full kernel's slice.
    reference = await scene.prepareView({ source: owner.surface.source, coverage: owner.surface.coverage,
      depth: owner.surface.depth, output: 'layer' });
    const partial = await owner.frame(capture, {
      name: 'real-thin-foreground-exact-target-ray-repair', phase: 0, checker: false,
      surfaceMode: 'thin', repair: true, referencePass: reference, targetPixel: [8, 6],
    });
    if (partial.target.diagnostic[0] !== 8 || partial.target.complete !== 0 || partial.target.count !== 0 ||
      partial.target.front !== partial.target.referenceFront ||
      partial.target.color.some((value, index) => value !== partial.target.referenceColor[index]))
      throw new Error('Actual geometric partial repair differs from current full kernel ' + JSON.stringify(partial));
    rows.push(partial);
    const disoccluded = await owner.frame(capture, {
      name: 'removed-thin-foreground-rejects-partial-history', phase: 0, checker: false,
      currentColor: 1, currentFront: 1000, targetPixel: [8, 6],
    }, false);
    if (disoccluded.target.diagnostic[0] !== 7 || disoccluded.target.color[0] !== 1 ||
      disoccluded.target.color[3] !== .5 || disoccluded.target.complete !== 1 || disoccluded.target.count !== 0)
      throw new Error('Partial history leaked after actual foreground removal ' + JSON.stringify(disoccluded));
    rows.push(disoccluded);
    return { status: 'passed', factor, cases: rows.length, rows,
      scope: 'Analytic native fixtures and real target-ray repair; continuous cloud motion and visual acceptance remain separate.' };
  } finally {
    if (reference) scene.releaseView(reference);
    owner.destroy();
  }
}
