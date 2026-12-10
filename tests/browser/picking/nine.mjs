import { writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
export async function verify(page, dir) {
  const rows = await page.evaluate(async () => {
    const { Viewer, Transforms, Cartesian3: C, Matrix4: M } = await import('/mapzeta.js');
    const enu = Transforms.eastNorthUpToFixedFrame(C.fromDegrees(116.459, 39.912, 0));
    window.pose = (d, z) => {
      const t = new C(0, 0, z),
        p = M.multiplyByPoint(enu, C.add(t, new C(d * 0.70710678, d * 0.70710678, 0), new C()), new C()),
        a = M.multiplyByPoint(enu, t, new C());
      return {
        destination: p,
        orientation: {
          direction: C.normalize(C.subtract(a, p, new C()), new C()),
          up: M.multiplyByPointAsVector(enu, C.UNIT_Z, new C()),
        },
      };
    };
    window.viewer = await Viewer.create('stage', {
      width: 960,
      height: 800,
      pixelRatio: 1,
      globe: false,
      camera: { view: pose(12000, 260) },
      rendering: { targetFrameRate: 60 },
      antiAliasingConfiguration: { mode: 'taa' },
      hdrConfiguration: { enabled: true, pipeline: 'unreal' },
    });
    window.errors = [];
    viewer.addEventListener('error', (e) => errors.push(e.message));
    window.models = [];
    return (await (await fetch('/manifest.json')).json()).models;
  });
  const hits = [];
  try {
    for (const row of rows) {
      await page.evaluate(async (row) => {
        const m = await viewer.scene.models.add(row.modelOptions);
        await m.readyPromise;
        models.push(m);
      }, row);
      console.log('ready', row.section);
    }
    await page.waitForFunction(
      async () => (await viewer.inspect()).gpu?.naniteStreaming?.residentMzttTiles === 9,
      {},
      { timeout: 45000, polling: 250 }
    );
    for (const [phase, dist] of [
      ['root', 10000],
      ['near', 230],
    ]) {
      for (const [i, row] of rows.entries()) {
        const z = row.modelOptions.mztt.bounds[2];
        await page.evaluate(
          async ({ dist, z }) => {
            await viewer.camera.setView(pose(dist, z));
          },
          { dist, z }
        );
        await page.waitForTimeout(i === 0 ? 1200 : phase === 'root' ? 220 : 850);
        const sample = await page.evaluate(async (modelId) => {
          const points = [
            [0, 0],
            [-2, 0],
            [2, 0],
            [0, 2],
            [-4, 2],
            [2, 2],
            [-3, -1],
            [0, -2],
          ].map(([dx, dy]) => ({ x: 480 + dx, y: 400 + dy }));
          const hits = await Promise.all(points.map((pt) => viewer.scene.pick(pt)));
          const index = hits.findIndex((hit) => hit?.modelId === modelId);
          return { pt: points[index], hit: hits[index] };
        }, i + 1);
        const { pt, hit } = sample;
        hits.push({ phase, section: row.section, pt, hit });
        console.log(phase, row.section, JSON.stringify(hit));
        if (i === 4 || i === 8)
          await page.screenshot({ path: dir + '/' + phase + '-' + row.section + '.png' });
        await writeFile(dir + '/nine-hits.json', JSON.stringify(hits, null, 2));
      }
    }
    const mixed = await page.evaluate(async (z) => {
      const { Transforms, Cartesian3: C, Matrix4: M } = await import('/mapzeta.js');
      const enu = Transforms.eastNorthUpToFixedFrame(C.fromDegrees(116.459, 39.912, 0));
      const placed = M.multiply(enu, M.fromTranslation(new C(85, 85, z)), new M());
      const cover = await viewer.scene.models.add({
        url: new URL('/front.gltf', location.href).href,
        modelMatrix: placed,
        scale: 12,
      });
      await cover.readyPromise;
      const point = { x: 480, y: 400 };
      const front = await viewer.scene.pick(point);
      await cover.destroy();
      const exposed = await viewer.scene.pick(point);
      const before = await viewer.configureRenderLoop({ enabled: false, targetFrameRate: 60 });
      const paused = await viewer.scene.pick(point);
      const after = await viewer.inspect();
      return { front, exposed, paused, frames: [before.frameSerial, after.frameSerial] };
    }, rows.at(-1).modelOptions.mztt.bounds[2]);
    await writeFile(dir + '/mixed.json', JSON.stringify(mixed, null, 2));
    assert.equal(mixed.front.kind, 'gltf');
    assert.equal(mixed.front.featureId, undefined);
    assert.equal(mixed.exposed.modelId, 9);
    assert.equal(mixed.paused.modelId, 9);
    assert.equal(mixed.frames[0], mixed.frames[1]);
    const errors = await page.evaluate(() => errors);
    await writeFile(dir + '/nine-errors.json', JSON.stringify(errors));
    assert.deepEqual(errors, []);
    for (const [n, r] of hits.entries()) {
      assert.equal(r.hit?.modelId, (n % 9) + 1, r.section);
      assert.ok(Number.isInteger(r.hit.featureId));
      assert.ok(Number.isInteger(r.hit.sourceMesh));
      assert.ok(Number.isInteger(r.hit.sourcePrimitive));
    }
  } finally {
    await page.evaluate(() => viewer.destroy()).catch(() => {});
  }
}
