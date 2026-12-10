import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parseExpression } from '@babel/parser';
import {
  CLOUD_REGIONAL_SEA_DETAIL_CYCLES_PER_TILE,
  CLOUD_REGIONAL_SEA_DETAIL_PERIOD_METRES,
  CLOUD_REGIONAL_SEA_TILE_COUNT_LON,
  CLOUD_REGIONAL_SEA_UNIFORM_BYTES,
  decodeCloudRegionalSeaVolume,
  downsampleRegionalSeaDetail,
  expandCloudShellForRegionalSea,
  packCloudRegionalSeaParameters,
} from '../../../../src/render/features/volume/clouds/CloudRegionalSeaVolume.ts';
import { CloudSeaLightingPass } from '../../../../src/render/features/volume/clouds/CloudSeaLightingPass.ts';
import { selectCloudFieldShaders } from '../../../../src/render/features/volume/clouds/CloudShaderSource.ts';
import sampling from '../../../../src/render/features/volume/clouds/shaders/cloudRegionalSeaSampling.wgsl';

const assets = 'src/render/features/volume/clouds/assets/';
const f = Math.fround;
const R = 6360000;
const tileCount = CLOUD_REGIONAL_SEA_TILE_COUNT_LON;
const detailCycles = CLOUD_REGIONAL_SEA_DETAIL_CYCLES_PER_TILE;
const detailPeriod = CLOUD_REGIONAL_SEA_DETAIL_PERIOD_METRES;
const tileMetres = (2 * Math.PI * R) / tileCount;
const sun = [1, 0, 0];

test('retained fields pair the view and shadow shaders with the same cyclone mode', () => {
  for (const [regionalSea, cyclone, id] of [
    [false, false, 'legacy'],
    [false, true, 'cyclone'],
    [true, false, 'regionalSea'],
    [true, true, 'regionalSea-cyclone'],
  ]) {
    const field = selectCloudFieldShaders(regionalSea, cyclone);
    assert.equal(field.id, id);
    for (const code of [field.view, field.shadow]) {
      assert.ok(code.includes('const CLOUD_CYCLONE_VOLUME_ENABLED:bool=' + cyclone + ';'), id);
    }
    assert.equal(field.view.includes('var cloudSeaLighting:'), regionalSea, id);
    assert.equal(field.shadow.includes('var cloudSeaLighting:'), false, id);
    assert.equal(field.shadow.includes('var cloudSeaSampler:'), regionalSea, id);
  }
});

test('real MZCS v1 decodes the registered production sections with preserved signed SDF', async () => {
  const file = await readFile(assets + 'regional_cloud_sea_512.mzcs');
  const registry = JSON.parse(await readFile(assets + 'sources.json', 'utf8')).assets;
  const entry = registry.find((a) => a.path === 'clouds/regional_cloud_sea_512.mzcs');
  assert.equal(file.length, entry.bytes);
  assert.equal(createHash('sha256').update(file).digest('hex'), entry.sha256);
  const payload = await decodeCloudRegionalSeaVolume(
    file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength)
  );
  assert.deepEqual(payload.modelingDims, [512, 512, 64]);
  assert.ok(payload.tileSizeMetres === 24576 || payload.tileSizeMetres === 49152);
  assert.deepEqual(
    [payload.baseAltitudeMetres, payload.topAltitudeMetres, payload.sdfMinMetres, payload.sdfMaxMetres],
    [650, 2250, -450, 1867]
  );
  assert.deepEqual(
    [payload.modeling.length, payload.detail.length, payload.cirrus.length],
    [67108864, 8388608, 262144]
  );
  assert.equal(
    createHash('sha256').update(payload.cirrus).digest('hex'),
    'da48f5ad8fc3a5f9a6f6d983e69973914455d92d3fd9b567beb02d7d96de5b2b'
  );
  const codes = new Set();
  for (let i = 3; i < payload.modeling.length; i += 4) {
    codes.add(payload.modeling[i]);
  }
  assert.ok(codes.has(32) && codes.size >= 64); // 32 decodes to -159.24 m inside the surface ramp.
});

test('MZCS rejects malformed headers, envelopes and decoded byte lengths', async () => {
  const file = await readFile(assets + 'regional_cloud_sea_512.mzcs');
  const header = file.subarray(0, 96);
  for (const [offset, word, reason] of [
    [0, 0, /magic or version/],
    [4, 2, /magic or version/],
    [8, 7, /compression/],
    [12, 513, /geometry/],
    [28, 0, /geometry/],
    [48, 0x7fc00000, /SDF range/],
    [64, 1, /reserved/],
    [52, 0, /section lengths/],
  ]) {
    const buffer = Uint8Array.from(header).buffer;
    new DataView(buffer).setUint32(offset, word, true);
    await assert.rejects(decodeCloudRegionalSeaVolume(buffer), reason);
  }
  for (const codec of [0, 1]) {
    const tiny = Buffer.from('789c63000000010001', 'hex'); // zlib stream for one zero byte
    const file = Buffer.concat([header, tiny, tiny, tiny]);
    file.writeUInt32LE(codec, 8);
    for (const offset of [52, 56, 60]) {
      file.writeUInt32LE(tiny.length, offset);
    }
    await assert.rejects(
      decodeCloudRegionalSeaVolume(file.buffer.slice(file.byteOffset, file.byteOffset + file.length)),
      /section length|decompressed MZCS/
    );
  }
});

test('detail mip box filters every channel and all eight distinct 2x2x2 neighborhoods', () => {
  const source = Uint8Array.from({ length: 4 ** 3 * 4 }, (_, i) => {
    const v = i >> 2;
    return [v, 255 - v, 17, v === 63 ? 255 : 0][i % 4];
  });
  const mip = downsampleRegionalSeaDetail(source, 4);
  const bases = [0, 2, 8, 10, 32, 34, 40, 42];
  assert.deepEqual(
    [...mip],
    bases.flatMap((base, i) => [base + 11, 245 - base, 17, i === 7 ? 32 : 0])
  );
  assert.deepEqual([...downsampleRegionalSeaDetail(mip, 2)], [32, 224, 17, 4]);
});

// Execute the straight-line expressions from the shipped coordinate functions in binary32.
// Their independent oracle below uses absolute longitude/latitude in binary64.
const arithmetic = {
  '+': (a, b) => a + b,
  '-': (a, b) => a - b,
  '*': (a, b) => a * b,
  '/': (a, b) => a / b,
  '<': (a, b) => a < b,
};
function elementwise(fn, a, b) {
  if (Array.isArray(a)) {
    return a.map((v, i) => elementwise(fn, v, Array.isArray(b) ? b[i] : b));
  }
  if (Array.isArray(b)) {
    return b.map((v) => elementwise(fn, a, v));
  }
  return f(fn(a, b));
}
const builtins = {
  ATM_PI: f(Math.PI),
  dot: (a, b) => a.reduce((s, v, i) => f(s + f(v * b[i])), 0),
  clamp: (x, a, b) => Math.min(b, Math.max(a, x)),
  max: Math.max,
  abs: Math.abs,
  log: (x) => f(Math.log(x)),
  atan2: (a, b) => f(Math.atan2(a, b)),
  select: (a, b, condition) => (condition ? b : a),
  fract: (x) => elementwise((v) => v - Math.floor(v), x),
  vec2f: (...v) => v.flat(),
  vec3f: (...v) => v.flat(),
  CloudRegionalSeaCoords: (uvw, detailUvw) => ({ uvw, detailUvw }),
};
function evaluate(expr, scope) {
  switch (expr.type) {
    case 'Identifier':
      return scope[expr.name];
    case 'NumericLiteral':
      return f(expr.value);
    case 'UnaryExpression':
      assert.equal(expr.operator, '-');
      return -evaluate(expr.argument, scope);
    case 'BinaryExpression':
      return elementwise(arithmetic[expr.operator], evaluate(expr.left, scope), evaluate(expr.right, scope));
    case 'CallExpression':
      return scope[expr.callee.name](...expr.arguments.map((a) => evaluate(a, scope)));
    case 'MemberExpression': {
      const object = evaluate(expr.object, scope);
      const name = expr.property.name;
      if (!Array.isArray(object)) {
        return object[name];
      }
      const components = [...name].map((c) => object['xyzw'.indexOf(c)]);
      return components.length === 1 ? components[0] : components;
    }
    default:
      throw new Error('Unsupported probe expression ' + expr.type);
  }
}
function coordinateProgram(name) {
  const start = sampling.indexOf('fn ' + name + '(');
  assert.ok(start >= 0);
  const body = sampling.slice(sampling.indexOf('{', start) + 1, sampling.indexOf('}', start));
  const statements = body
    .trim()
    .split(';')
    .filter((s) => s.trim())
    .map((s) => {
      const match = /^\s*(?:let (\w+) = |return )([\s\S]+)$/.exec(s);
      return [match[1], parseExpression(match[2])];
    });
  return (scope) => {
    for (const [key, expr] of statements) {
      const value = evaluate(expr, scope);
      if (!key) {
        return value;
      }
      scope[key] = value;
    }
  };
}
const angularDelta = coordinateProgram('cloudRegionalSeaAngularDelta');
const coordinates = coordinateProgram('cloudRegionalSeaCoords');
const rowNames = [
  ...sampling.match(/struct CloudRegionalSeaParameters\s*\{([^}]+)\}/)[1].matchAll(/(\w+): vec4f/g),
].map((m) => m[1]);
function position(lon, lat, h) {
  return [
    (R + h) * Math.cos(lat) * Math.cos(lon),
    (R + h) * Math.cos(lat) * Math.sin(lon),
    (R + h) * Math.sin(lat),
  ];
}
function sample(observer, point, height, options = {}) {
  const p = packCloudRegionalSeaParameters(
    undefined,
    options.motion,
    options.time ?? 0,
    R,
    observer,
    sun,
    true
  );
  const scope = {
    ...builtins,
    cloudRegionalSea: Object.fromEntries(
      rowNames.map((name, i) => [name, Array.from(p.slice(4 * i, 4 * i + 4))])
    ),
    relPos: point.map((v, i) => f(v - observer[i])),
    height: f(height),
    observerRadius: f(Math.hypot(...observer)),
    planetRadius: f(R),
  };
  scope.cloudRegionalSeaAngularDelta = (relPos, height, observerRadius, planetRadius) =>
    angularDelta({ ...scope, relPos, height, observerRadius, planetRadius });
  return coordinates(scope);
}
function wrappedDifference(a, b) {
  const delta = a - b;
  return delta - Math.round(delta);
}
test('macro and detail phases meet exactly at equatorial tile and antimeridian boundaries', () => {
  const origin = position(0, 0, 1000);
  const seam = position((2 * Math.PI) / tileCount, 0, 1000);
  const end = sample(seam, seam, 1000);
  const start = sample(origin, origin, 1000);
  assert.equal(Math.abs(wrappedDifference(start.uvw[0], end.uvw[0])), 0);
  assert.equal(Math.abs(wrappedDifference(start.detailUvw[0], end.detailUvw[0])), 0);
  const west = position(-Math.PI, 0.38, 1000);
  const east = position(Math.PI, 0.38, 1000);
  assert.deepEqual(sample(west, west, 1000), sample(east, east, 1000));
});

test('packed binary64 phases and production WGSL retain world position under 50 km observer rebasing', (t) => {
  let worst = 0;
  for (const lat of [-76, -42, 0, 38, 75].map((v) => (v * Math.PI) / 180)) {
    for (const lon of [Math.PI - 1e-5, (2 * Math.PI) / tileCount, -2.17]) {
      const point = position(lon, lat, 1300);
      const absolute = [
        (lon / (2 * Math.PI)) * tileCount,
        (Math.atanh(Math.sin(lat)) / (2 * Math.PI)) * tileCount,
      ];
      const baseline = sample(position(lon, lat, 700), point, 1300);
      for (const bearing of [0, 0.65, 2.8, 4.2]) {
        for (const metres of [1, 128, 24576, 49152, 50000]) {
          const angle = metres / R;
          const phi = Math.asin(
            Math.sin(lat) * Math.cos(angle) + Math.cos(lat) * Math.sin(angle) * Math.cos(bearing)
          );
          const lambda =
            lon +
            Math.atan2(
              Math.sin(bearing) * Math.sin(angle) * Math.cos(lat),
              Math.cos(angle) - Math.sin(lat) * Math.sin(phi)
            );
          const result = sample(position(lambda, phi, 700), point, 1300);
          for (const [key, cycles] of [
            ['uvw', 1],
            ['detailUvw', detailCycles],
          ]) {
            for (let axis = 0; axis < 2; axis++) {
              for (const expected of [absolute[axis] * cycles, baseline[key][axis]]) {
                worst = Math.max(
                  worst,
                  (Math.abs(wrappedDifference(result[key][axis], expected)) * tileMetres * Math.cos(lat)) /
                    cycles
                );
              }
            }
          }
          assert.equal(result.detailUvw[2], 650 / detailPeriod);
        }
      }
    }
  }
  assert.ok(worst < 0.05, 'worst rebasing error ' + worst + ' m');
  t.diagnostic('Maximum world error ' + worst.toFixed(6) + ' m');
});

test('uniform packing reuses storage, clamps polar frame and wraps signed shared motion in binary64', () => {
  const target = new Float32Array(40);
  const motion = { enabled: true, speed: 1.5, timeOffsetSeconds: -1e8, detailAdvectionSpeed: 0.7 };
  const obs = position(-2.3, 0.6, 800);
  const packed = packCloudRegionalSeaParameters({}, motion, 31, R, obs, sun, true, target);
  assert.equal(packed, target);
  assert.equal(packed.byteLength, CLOUD_REGIONAL_SEA_UNIFORM_BYTES);
  const drift = (motion.timeOffsetSeconds + 31 * motion.speed) * 18 * 0.7;
  const expected = [
    (drift * 0.87) / tileMetres,
    (drift * 0.44) / tileMetres,
    (1.15 * drift * 0.87) / detailPeriod,
    (1.15 * drift * 0.44) / detailPeriod,
  ].map((v) => f(v - Math.floor(v)));
  assert.deepEqual([...packed.slice(36)], expected);
  const moving = sample(obs, obs, 800, { motion, time: 31 });
  const stationary = sample(obs, obs, 800, { motion: { ...motion, enabled: false }, time: 31 });
  assert.notDeepEqual(moving, stationary);
  assert.deepEqual(moving, sample(obs, obs, 800, { motion, time: 31 }));
  assert.deepEqual(stationary, sample(obs, obs, 800, { motion: { ...motion, enabled: false }, time: 1e10 }));
  for (const sign of [-1, 1]) {
    packCloudRegionalSeaParameters({}, undefined, 0, R, [0, 0, sign * (R + 800)], sun, true, target);
    assert.equal(target[22], sign);
    assert.equal(target[24], f(Math.sin((sign * 82 * Math.PI) / 180)));
    assert.equal(target[23], f(Math.cos((82 * Math.PI) / 180)));
    for (const i of [12, 16, 20]) {
      const axis = target.slice(i, i + 3);
      assert.ok(Math.abs(Math.hypot(...axis) - 1) < 1e-6);
      assert.equal(Math.abs(target[32 + (i - 12) / 4] - axis[0]), 0);
    }
  }
});

test('active regional sea expands the existing shell and inactive settings preserve identity', () => {
  const shell = { minimumHeight: 750, maximumHeight: 11200 };
  assert.equal(expandCloudShellForRegionalSea(shell, undefined, false), shell);
  assert.equal(expandCloudShellForRegionalSea(shell, { enabled: false }, true), shell);
  assert.deepEqual(expandCloudShellForRegionalSea(shell, undefined, true), {
    minimumHeight: 650,
    maximumHeight: 11200,
  });
  assert.equal(expandCloudShellForRegionalSea(shell, { baseAltitudeMetres: 900 }, true), shell);
});

test('lighting owner dispatches on accumulated changes and retries rejected submissions', async (t) => {
  const writes = [];
  const dispatches = [];
  const releases = [];
  const texture = {};
  const buffer = {};
  const group = { key: 'sea', bindGroup: {} };
  const backend = {
    device: {
      queue: {
        writeBuffer: (b, offset, values) => {
          assert.equal(b, buffer);
          writes.push([...values]);
        },
      },
    },
    shaderCompiler: { acquireModule: async () => ({}), release: () => releases.push('shader') },
    bindGroupLayouts: {
      getOrCreate: async (spec) => {
        assert.ok(spec.entries.length === 4 || spec.entries.length === 0);
        return {};
      },
    },
    pipelineLayouts: {
      getOrCreate: async (records) => {
        assert.equal(records.length, 4);
        return {};
      },
    },
    pipelineCompiler: {
      acquireCompute: async () => ({ pipeline: {} }),
      release: () => releases.push('pipeline'),
    },
    resources: { get: (v) => v },
    bindGroups: {
      getOrCreate: async () => group,
      release: () => releases.push('group'),
      getReferenceCount: () => 0,
      invalidate: () => {},
    },
    createTextureResource: (spec) => {
      assert.deepEqual(spec.size, [256, 256, 32]);
      assert.equal(spec.format, 'rgba16float');
      return texture;
    },
    createTextureView: () => ({}),
    createBufferResource: (spec) => {
      assert.equal(spec.size, 64);
      return buffer;
    },
    releaseTextureResource: (v) => {
      assert.equal(v, texture);
      releases.push('texture');
    },
    releaseBufferResource: (v) => {
      assert.equal(v, buffer);
      releases.push('buffer');
    },
  };
  const encoder = {
    beginComputePass: ({ label }) => {
      assert.equal(label, 'Cloud regional sea 3D lighting');
      return {
        setPipeline() {},
        setBindGroup() {},
        dispatchWorkgroups: (...n) => dispatches.push(n),
        end() {},
      };
    },
  };
  Object.assign(globalThis, {
    GPUTextureUsage: { STORAGE_BINDING: 8, TEXTURE_BINDING: 4 },
    GPUBufferUsage: { UNIFORM: 64, COPY_DST: 8 },
  });
  const owner = await CloudSeaLightingPass.create(backend, {}, {});
  t.after(() => owner.destroy());
  const capture = (degrees = 0, cosLat = 1, density = 1, thickness = 1600) =>
    owner.capture(
      [Math.cos((degrees * Math.PI) / 180), Math.sin((degrees * Math.PI) / 180), 0],
      cosLat,
      f(tileMetres),
      thickness,
      density,
      -450,
      1867,
      [512, 512, 64]
    );
  assert.ok(owner.view);
  assert.equal(capture(), true);
  owner.encode(encoder);
  owner.settle(false);
  assert.equal(owner.isDirty, true);
  owner.encode(encoder);
  owner.settle(true);
  assert.equal(owner.isDirty, false);
  const moving = { enabled: true, speed: 1, detailAdvectionSpeed: 1, timeOffsetSeconds: 0 };
  const packed = new Float32Array(40);
  for (let i = 0; i < 30; i++) {
    const camera = position(-Math.PI / 2 + i * 0.00015, 0, 900 + i);
    packCloudRegionalSeaParameters(undefined, moving, i * 60, R, camera, sun, true, packed);
    assert.equal(
      owner.capture(packed.subarray(32, 35), packed[23], packed[35], 1600, 1, -450, 1867, [512, 512, 64]),
      false
    );
    owner.encode(encoder);
    owner.settle(true);
  }
  assert.equal(writes.length, 1);
  assert.equal(dispatches.length, 2);
  assert.deepEqual(dispatches[0], [64, 64, 8]);
  assert.deepEqual(writes[0].slice(8), [f(0.019), f(0.011), -450, 2317, 512, 512, 64, 1]);
  for (const args of [
    [0.51, 1, 1],
    [0.51, 0.97, 1],
    [0.51, 0.97, 1.2],
    [0.51, 0.97, 1.2, 1700],
  ]) {
    assert.equal(capture(...args), true);
    owner.encode(encoder);
    owner.settle(true);
  }
  assert.deepEqual(owner.statistics, { dispatches: 6, acceptedDispatches: 5 });
  owner.destroy();
  owner.destroy();
  assert.deepEqual(releases, ['group', 'pipeline', 'shader', 'buffer', 'texture']);
});
