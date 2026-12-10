import { createRequire } from 'node:module';
import { freemem } from 'node:os';
import { createServer } from 'node:http';
import { readFile, stat, writeFile, mkdir } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { resolve, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [mode, output, assetRoot] = process.argv.slice(2);
if (!output || !['gltf', 'nine'].includes(mode) || (mode === 'nine' && !assetRoot))
  throw Error('Usage: node tests/browser/picking/run.mjs gltf|nine OUTPUT [TILES]');
const dir = resolve(output),
  tiles = assetRoot && resolve(assetRoot);
await mkdir(dir, { recursive: true });
const { chromium } = createRequire(repo + '/package.json')('playwright-core');
const nine = mode === 'nine',
  log = [],
  errors = [];
if (nine && freemem() < 8 * 1024 ** 3) throw Error('Nine-section test needs 8 GiB free memory.');
const config = JSON.parse(await readFile(resolve(repo, 'tools/projectConfig.json'), 'utf8'));
function triangle(feature) {
  const bytes = Buffer.alloc(45);
  [-1, -1, 0, 1, -1, 0, 0, 1, 0].forEach((v, i) => bytes.writeFloatLE(v, i * 4));
  [0, 1, 2].forEach((v, i) => bytes.writeUInt16LE(v, i * 2 + 36));
  return {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, ...(feature ? { _FEATURE_ID_0: 2 } : {}) },
            indices: 1,
            material: 0,
            ...(feature
              ? {
                  extensions: { EXT_mesh_features: { featureIds: [{ featureCount: 1, attribute: 0 }] } },
                  extras: { part: 'rear' },
                }
              : {}),
          },
        ],
      },
    ],
    materials: [{ doubleSided: true }],
    buffers: [{ byteLength: 45, uri: 'data:application/octet-stream;base64,' + bytes.toString('base64') }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: 36 },
      { buffer: 0, byteOffset: 36, byteLength: 6 },
      { buffer: 0, byteOffset: 42, byteLength: 3 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
      { bufferView: 2, componentType: 5121, count: 3, type: 'SCALAR' },
    ],
    ...(feature ? { extensionsUsed: ['EXT_mesh_features'] } : {}),
  };
}
const server = createServer(async (q, r) => {
  const url = decodeURIComponent(new URL(q.url, 'http://localhost').pathname);
  if (url === '/')
    return r
      .writeHead(200, { 'content-type': 'text/html' })
      .end('<style>*{margin:0}</style><link rel="icon" href="data:,"><div id="stage"></div>');
  if (url === '/table.gltf') {
    const doc = triangle(true);
    doc.extensionsUsed.push('EXT_structural_metadata');
    doc.meshes[0].primitives[0].extensions.EXT_mesh_features.featureIds[0].propertyTable = 0;
    doc.extensions = {
      EXT_structural_metadata: {
        schema: {
          id: 'pick',
          classes: { door: { properties: { height: { type: 'SCALAR', componentType: 'UINT16' } } } },
        },
        propertyTables: [{ class: 'door', count: 1, properties: { height: { values: 3 } } }],
      },
    };
    const bin = Buffer.alloc(48);
    Buffer.from(doc.buffers[0].uri.split(',')[1], 'base64').copy(bin);
    bin.writeUInt16LE(217, 46);
    doc.buffers[0] = {
      byteLength: 48,
      uri: 'data:application/octet-stream;base64,' + bin.toString('base64'),
    };
    doc.bufferViews.push({ buffer: 0, byteOffset: 46, byteLength: 2 });
    return r.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(doc));
  }
  if (url === '/front.gltf' || url === '/rear.gltf')
    return r
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(triangle(url === '/rear.gltf')));
  const root = /^\/(?:mapzeta\.js|workers\/|chunks\/|assets\/)/.test(url) ? repo + '/dist' : tiles;
  if (!root) return r.writeHead(404).end();
  const file = resolve(root, '.' + url);
  if (relative(root, file).startsWith('..')) return r.writeHead(403).end();
  const rec = { url, range: q.headers.range };
  log.push(rec);
  try {
    const size = (await stat(file)).size;
    let a = 0,
      b = size - 1;
    const h = {
      'content-type': /\.m?js$/.test(file)
        ? 'text/javascript'
        : file.endsWith('.json')
          ? 'application/json'
          : 'application/octet-stream',
      'accept-ranges': 'bytes',
    };
    if (rec.range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(rec.range);
      if (!m || +m[1] >= size) {
        rec.status = 416;
        return r.writeHead(416).end();
      }
      a = +m[1];
      b = m[2] ? Math.min(+m[2], size - 1) : size - 1;
      h['content-range'] = 'bytes ' + a + '-' + b + '/' + size;
    }
    rec.status = rec.range ? 206 : 200;
    h['content-length'] = b - a + 1;
    r.writeHead(rec.status, h);
    const stream = createReadStream(file, { start: a, end: b });
    r.on('close', () => stream.destroy());
    stream.pipe(r);
  } catch (e) {
    rec.status = 404;
    r.writeHead(404).end();
  }
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
let browser;
const deadline = setTimeout(() => {
  void browser?.close();
}, 120000);
try {
  browser = await chromium.launch({
    headless: true,
    executablePath: config.tests.browserExecutable,
    args: ['--force-high-performance-gpu'],
  });
  const page = await browser.newPage({ viewport: { width: 960, height: 800 } });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.type() === 'warning') console.log(m.type(), m.text().slice(0, 280));
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  if (!nine) {
    const result = await page.evaluate(async () => {
      const { Viewer, Cartesian3: C, Matrix4: M } = await import('/mapzeta.js');
      const viewer = await Viewer.create('stage', {
        width: 800,
        height: 600,
        pixelRatio: 1,
        globe: false,
        camera: {
          view: {
            destination: new C(6378150, 0, 0),
            orientation: { direction: new C(-1, 0, 0), up: new C(0, 0, 1) },
          },
        },
        antiAliasingConfiguration: { mode: 'off' },
      });
      const errors = [];
      viewer.addEventListener('error', (e) => errors.push(e.message));
      const hit = () => viewer.scene.pick({ x: 400, y: 300 });
      try {
        const rear = await viewer.scene.models.add({
          url: new URL('/rear.gltf', location.href).href,
          modelMatrix: M.fromTranslation(new C(6378137, 0, 0)),
          scale: 3,
        });
        await rear.readyPromise;
        const rearHit = await hit();
        const front = await viewer.scene.models.add({
          url: new URL('/front.gltf', location.href).href,
          modelMatrix: M.fromTranslation(new C(6378140, 0, 0)),
          scale: 3,
        });
        await front.readyPromise;
        const frontHit = await hit(),
          empty = await viewer.scene.pick({ x: 2, y: 2 });
        await front.destroy();
        const again = await hit();
        await rear.destroy();
        const m = await viewer.scene.models.add({
          url: new URL('/table.gltf', location.href).href,
          modelMatrix: M.fromTranslation(new C(6378137, 0, 0)),
          scale: 3,
        });
        await m.readyPromise;
        const [tableHit, bg] = await Promise.all([hit(), viewer.scene.pick({ x: 2, y: 2 })]);
        const before = await viewer.configureRenderLoop({ enabled: false, targetFrameRate: 60 });
        const pausedHit = await hit();
        const after = await viewer.inspect();
        return {
          rearHit,
          frontHit,
          again,
          tableHit,
          pausedHit,
          pausedFrames: [before.frameSerial, after.frameSerial],
          bg: bg ?? null,
          empty: empty ?? null,
          errors,
        };
      } finally {
        await viewer.destroy();
      }
    });
    await writeFile(dir + '/gltf.json', JSON.stringify(result, null, 2));
    console.log(result);
    assert.equal(result.rearHit.featureId, 0);
    assert.equal(result.rearHit.metadata.part, 'rear');
    assert.equal(result.frontHit.sourcePrimitive, 0);
    assert.equal(result.frontHit.featureId, undefined);
    assert.notEqual(result.frontHit.modelId, result.rearHit.modelId);
    assert.deepEqual(result.again, result.rearHit);
    assert.equal(result.empty, null);
    assert.deepEqual(result.errors, []);
    assert.equal(result.tableHit.metadata.properties.height, 217);
    assert.equal(result.bg, null);
    assert.deepEqual(result.pausedHit, result.tableHit);
    assert.equal(result.pausedFrames[0], result.pausedFrames[1]);
  } else {
    await (await import('./nine.mjs')).verify(page, dir);
  }
  assert.deepEqual(errors, []);
} finally {
  clearTimeout(deadline);
  await writeFile(
    dir + '/' + (nine ? 'nine' : 'gltf') + '-requests.json',
    JSON.stringify({ log, errors }, null, 2)
  );
  await browser?.close();
  server.closeAllConnections();
  server.close();
}
