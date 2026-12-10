import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it, mock } from 'node:test';
import AtmosphereConfiguration from '../../../src/shared/environment/AtmosphereConfiguration.js';
import { normalizeAtmosphereOverrides } from '../../../src/shared/environment/AtmosphereParameters.js';
import AtmosphereLutScheduler from '../../../src/render/features/environment/atmosphere/AtmosphereLutScheduler.js';
import {
  createAtmosphereUniformValues,
  vectorMembers,
} from '../../../src/render/features/environment/atmosphere/AtmosphereUniformValues.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { atmosphereMediumCode } from '../../../src/render/features/environment/atmosphere/AtmosphereShaderSource.js';
import tCode from '../../../src/render/features/environment/atmosphere/shaders/transmittance.wgsl';
import msCode from '../../../src/render/features/environment/atmosphere/shaders/multipleScattering.wgsl';

/**
 * @private Admit one actual enabled physical request; no numerical implementation is supplied by the test.
 */
function _resolved() {
  return AtmosphereConfiguration.resolve(AtmosphereConfiguration.normalize({ enabled: true }));
}

it('atmosphere configuration detaches replacements with canonical field order', () => {
  const owner = new AtmosphereConfiguration();
  owner.update({
    enabled: true,
    parameters: { mieAnisotropy: 0.2, atmosphereHeight: 70000 },
    color: { contrast: 2, saturation: 0.8 },
  });
  const resolved = owner.getResolved();
  assert.equal(
    owner.update({
      color: { saturation: 0.8, contrast: 2 },
      parameters: { atmosphereHeight: 70000, mieAnisotropy: 0.2 },
      enabled: true,
    }),
    false
  );
  assert.equal(owner.getResolved(), resolved);
  assert.equal(owner.revision, 1);
});
it('atmosphere boundary rejects all executable record levels without invoking getters', () => {
  let calls = 0;
  const accessor = {
    get enabled() {
      calls++;
      return true;
    },
  };
  const parameters = {
    get mieAnisotropy() {
      calls++;
      return 0.2;
    },
  };
  const color = {
    get contrast() {
      calls++;
      return 2;
    },
  };
  const triple = [0, 0, 0];
  Object.defineProperty(triple, 0, {
    enumerable: true,
    get() {
      calls++;
      return 0;
    },
  });
  for (const value of [
    accessor,
    { parameters },
    { color },
    { parameters: { rayleighScattering: triple } },
    { color: { whiteBalance: triple } },
  ]) {
    assert.throws(() => AtmosphereConfiguration.normalize(value), TypeError);
  }
  assert.equal(calls, 0);
});
it('atmosphere boundary rejects sparse, symbolic, extra and explicit invalid array channels', () => {
  const sparse = new Array(3);
  const symbolic = [0, 0, 0];
  const extra = [0, 0, 0];
  Object.defineProperty(symbolic, Symbol('extra'), { value: 1 });
  Object.defineProperty(extra, 'extra', { value: 1 });
  for (const value of [sparse, symbolic, extra, [0, -0, 0], [0, NaN, 0], [0, Infinity, 0]]) {
    assert.throws(() => normalizeAtmosphereOverrides({ rayleighScattering: value }), TypeError);
  }
  assert.throws(() => normalizeAtmosphereOverrides({ mieAnisotropy: undefined }), TypeError);
  assert.throws(() => normalizeAtmosphereOverrides({ rayleighScattering: undefined }), TypeError);
});
it('atmosphere medium keys exclude phase/scatter/albedo from T while retaining them in MS dependencies', () => {
  const base = _resolved();
  for (const parameters of [
    { mieAnisotropy: 0.2 },
    { groundAlbedo: [0, 0, 0] },
    { mieScattering: [0, 0, 0] },
  ]) {
    const next = AtmosphereConfiguration.resolve(
      AtmosphereConfiguration.normalize({ enabled: true, parameters })
    );
    assert.equal(next.transmittanceKey, base.transmittanceKey);
    assert.notEqual(next.mediumKey, base.mediumKey);
  }
  const quality = AtmosphereConfiguration.resolve(
    AtmosphereConfiguration.normalize({ enabled: true, quality: 'high' })
  );
  assert.notEqual(quality.transmittanceKey, base.transmittanceKey);
});
it('atmosphere retained chunk and settlement workspaces create no new frame records', () => {
  const resolved = _resolved();
  const scheduler = new AtmosphereLutScheduler();
  scheduler.setDesired(resolved);
  scheduler.beginCandidate({ resolved, reusedTransmittance: false });
  const first = scheduler.planFrame(() => true);
  const a = first[0];
  const b = first[1];
  const settled = scheduler.endFrame(false);
  for (let frame = 0; frame < 240; frame++) {
    assert.equal(
      scheduler.planFrame(() => true),
      first
    );
    assert.equal(first[0], a);
    assert.equal(first[1], b);
    assert.equal(scheduler.endFrame(false), settled);
  }
  assert.equal(scheduler.candidate!.transmittanceRow, 0);
  assert.equal(scheduler.statistics.discardedChunks, 482);
});
it('atmosphere stable frame inputs never serialize config/views or clone uniform vectors', () => {
  const owner = new AtmosphereConfiguration();
  owner.update({ enabled: true });
  const resolved = owner.getResolved();
  const scheduler = new AtmosphereLutScheduler();
  const values = createAtmosphereUniformValues(resolved);
  const vectors = vectorMembers.map((name) => values[name]);
  scheduler.setDesired(resolved);
  scheduler.beginCandidate({ resolved, reusedTransmittance: false });
  const stringify = mock.method(JSON, 'stringify', () => {
    throw new Error('unexpected frame serialization');
  });
  try {
    for (let frame = 0; frame < 240; frame++) {
      assert.equal(owner.getResolved(), resolved);
      scheduler.setDesired(resolved);
      scheduler.planFrame(() => false);
      scheduler.endFrame(true);
      assert.equal(createAtmosphereUniformValues(resolved, undefined, undefined, values), values);
      for (let index = 0; index < vectorMembers.length; index++) {
        assert.equal(values[vectorMembers[index]!], vectors[index]);
      }
    }
  } finally {
    stringify.mock.restore();
  }
});
it('atmosphere one-credit generation completes exactly sixteen accepted standard chunks', () => {
  const resolved = _resolved();
  const scheduler = new AtmosphereLutScheduler();
  scheduler.setDesired(resolved);
  scheduler.beginCandidate({ resolved, reusedTransmittance: false });
  for (let frame = 0; frame < 16; frame++) {
    let available = 1;
    const chunks = scheduler.planFrame(() => available-- > 0);
    assert.equal(chunks.length, 1);
    scheduler.endFrame(true);
    if (frame < 15) {
      assert.equal(scheduler.active, undefined);
    }
  }
  assert.equal(scheduler.active!.transmittanceRow, 64);
  assert.equal(scheduler.active!.multipleScatteringRow, 32);
  assert.equal(scheduler.statistics.acceptedChunks, 16);
});
it("atmosphere's authoritative 24-vector/two-matrix ABI is exactly 512 bytes", () => {
  const packer = new UniformPacker({
    members: [
      ...vectorMembers.map((name) => ({ name, type: 'vec4<f32>' })),
      { name: 'inverseProjection', type: 'mat4x4<f32>' },
      { name: 'inverseViewRotation', type: 'mat4x4<f32>' },
    ],
  });
  const layout = packer.getLayout();
  const values = createAtmosphereUniformValues(_resolved());
  const bytes = packer.pack(values);
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(layout.blockSize, 512);
  assert.equal(layout.members[17]!.name, 'dispatch');
  assert.equal(layout.members[17]!.offset, 272);
  assert.equal(layout.members[24]!.offset, 384);
  assert.equal(layout.members[25]!.offset, 448);
  assert.equal(data.getFloat32(0, true), 6360);
  assert.equal(data.getFloat32(4, true), 6420);
  assert.equal(data.getFloat32(384, true), 1);
  assert.equal(data.getFloat32(448, true), 1);
});
it('atmosphere T/MS retain the exact original WGSL numerical bodies', () => {
  const source = readFileSync(
    'artifacts/migration/atmosphereMedium/reference/AtmosphereShaderLibrary.js',
    'utf8'
  );
  const medium = source.match(/const mediumCode = `([\s\S]*?)`;/)![1]!;
  const sampling = source.match(/const transmittanceSamplingCode = `([\s\S]*?)`;/)![1]!;
  assert.ok(atmosphereMediumCode.includes(medium));
  for (const [path, code] of [
    ['createAtmosphereTransmittanceArtifact.js', tCode],
    ['createAtmosphereMultiScatteringArtifact.js', msCode],
  ] as const) {
    const original = readFileSync('artifacts/migration/atmosphereMedium/reference/' + path, 'utf8');
    const start = original.indexOf('\n@group(2)');
    const end = original.indexOf('`;', start);
    assert.equal(
      code.trim(),
      original
        .slice(start + 1, end)
        .replace('${transmittanceSamplingCode}', sampling)
        .trim()
    );
  }
  assert.equal((atmosphereMediumCode.match(/vec4f,/g) ?? []).length, 24);
});
