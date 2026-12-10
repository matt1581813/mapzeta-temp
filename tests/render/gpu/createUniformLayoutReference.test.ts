import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import {
  createUniformLayoutReference,
  validateUniformLayoutReference,
} from '../../../src/render/gpu/uniforms/createUniformLayoutReference.js';

/** Restore preparation-only spies between original assertion groups. */
afterEach(() => mock.restoreAll());

/**
 * @param fields Ordered name/native-type pairs.
 * @returns The actual CPU packer; no GPU or legacy engine fixture.
 */
function createPacker(fields: readonly (readonly [string, string])[]): UniformPacker {
  return new UniformPacker({ members: fields.map(([name, type]) => ({ name, type })) });
}

/**
 * @returns The reviewed DepthPlane frame/pass/draw layouts with MapZeta uniform names.
 */
function createDepthPlanePackers() {
  return {
    frame: createPacker([
      ['MZ_view', 'mat4x4<f32>'],
      ['MZ_ellipsoidInverseRadii', 'vec3<f32>'],
    ]),
    pass: createPacker([
      ['MZ_projection', 'mat4x4<f32>'],
      ['MZ_viewport', 'vec4<f32>'],
      ['MZ_frustumPlanes', 'vec4<f32>'],
      ['MZ_orthographicIn3D', 'f32'],
    ]),
    draw: createPacker([
      ['MZ_modelView', 'mat4x4<f32>'],
      ['MZ_inverseModelView', 'mat4x4<f32>'],
    ]),
  };
}

describe('createUniformLayoutReference: migrated original assertions', () => {
  it('creates compact immutable summaries for the three DepthPlane uniform blocks', async () => {
    const packers = createDepthPlanePackers();
    const references = {
      frame: await createUniformLayoutReference(packers.frame),
      pass: await createUniformLayoutReference(packers.pass),
      draw: await createUniformLayoutReference(packers.draw),
    };
    assert.deepEqual(references.frame, {
      schemaVersion: 1,
      addressSpace: 'uniform',
      alignment: 16,
      blockSize: 80,
      layoutId: packers.frame.layoutId,
    });
    assert.equal(references.pass.blockSize, 112);
    assert.equal(references.draw.blockSize, 128);
    for (const reference of Object.values(references)) {
      assert.equal(Object.isFrozen(reference), true);
      assert.equal('members' in reference, false);
      assert.equal('getLayout' in reference, false);
      assert.deepEqual(structuredClone(reference), reference);
    }
  });

  it('validates metadata and the complete Packer schema hash', async () => {
    const packer = createPacker([
      ['projection', 'mat4x4<f32>'],
      ['viewport', 'vec4<f32>'],
    ]);
    const reference = await createUniformLayoutReference(packer);
    assert.deepEqual(await validateUniformLayoutReference(reference, packer), reference);
    const reordered = createPacker([
      ['viewport', 'vec4<f32>'],
      ['projection', 'mat4x4<f32>'],
    ]);
    assert.deepEqual(await validateUniformLayoutReference(reference, reordered), reference);
  });

  // Preserve every original Manifest numeric edge case as well as this API's existing15-byte case.
  for (const [field, value] of [
    ['schemaVersion', 2],
    ['addressSpace', 'storage'],
    ['alignment', 8],
    ['alignment', 24],
    ['alignment', Number.MAX_SAFE_INTEGER + 1],
    ['alignment', 16.5],
    ['blockSize', 0],
    ['blockSize', -1],
    ['blockSize', 15],
    ['blockSize', 81],
    ['blockSize', Number.MAX_SAFE_INTEGER + 1],
    ['layoutId', 42],
  ] as const) {
    it(`rejects malformed reference ${field} before Packer hashing (${String(value).slice(0, 12)})`, async () => {
      const packer = createPacker([['value', 'f32']]);
      const reference = await createUniformLayoutReference(packer);
      const getLayoutId = mock.method(UniformPacker.prototype, 'getLayoutId');
      await assert.rejects(
        validateUniformLayoutReference({ ...reference, [field]: value }, packer),
        /reference/
      );
      assert.equal(getLayoutId.mock.callCount(), 0);
    });
  }

  it('captures accessor references without invoking them or the Packer API', async () => {
    const packer = createPacker([['value', 'f32']]);
    const reference = await createUniformLayoutReference(packer);
    let reads = 0;
    const getLayoutId = mock.method(UniformPacker.prototype, 'getLayoutId');
    for (const field of ['layoutId', 'blockSize'] as const) {
      const accessorReference = { ...reference };
      Object.defineProperty(accessorReference, field, {
        enumerable: true,
        /** Unknown field access must remain unexecuted at the actual reference boundary. */ get() {
          reads++;
          return reference[field];
        },
      });
      await assert.rejects(validateUniformLayoutReference(accessorReference, packer), new RegExp(field));
    }
    assert.equal(reads, 0);
    assert.equal(getLayoutId.mock.callCount(), 0);
  });

  it('rejects duck-typed packers without reading their methods', async () => {
    let reads = 0;
    const fakePacker: unknown = Object.defineProperty(Object.create(null), 'getLayout', {
      get() {
        ++reads;
        return () => undefined;
      },
    });
    await assert.rejects(createUniformLayoutReference(fakePacker), /UniformPacker/);
    assert.equal(reads, 0);
  });

  it("reuses the Packer's cached schema digest instead of hashing a second layout", async () => {
    const packer = createPacker([['value', 'f32']]);
    const digest = mock.method(crypto.subtle, 'digest');
    const reference = await createUniformLayoutReference(packer);
    await validateUniformLayoutReference(reference, packer);
    assert.equal(digest.mock.callCount(), 0);
  });
});

describe('uniform layout reference boundary and asynchronous ownership', () => {
  it('captures caller data before hashing and returns an independent frozen snapshot', async () => {
    const packer = createPacker([['value', 'f32']]);
    const reference = await createUniformLayoutReference(packer);
    let finish!: (hash: string) => void;
    const pending = new Promise<string>((resolve) => {
      finish = resolve;
    });
    mock.method(UniformPacker.prototype, 'getLayoutId', () => pending);
    const caller = { ...reference };
    const validating = validateUniformLayoutReference(caller, packer);
    caller.layoutId = '0'.repeat(64);
    caller.blockSize = 32;
    finish(reference.layoutId);
    const result = await validating;
    assert.deepEqual(result, reference);
    assert.notEqual(result, caller);
    assert.equal(Object.isFrozen(result), true);
  });

  it('rejects valid but incompatible summaries before calling the hash API', async () => {
    const packer = createPacker([['value', 'f32']]);
    const reference = await createUniformLayoutReference(packer);
    const hash = mock.method(UniformPacker.prototype, 'getLayoutId');
    await assert.rejects(
      validateUniformLayoutReference({ ...reference, blockSize: 32 }, packer),
      /reference.blockSize/
    );
    await assert.rejects(
      validateUniformLayoutReference({ ...reference, alignment: 32, blockSize: 32 }, packer),
      /reference.alignment/
    );
    assert.equal(hash.mock.callCount(), 0);
  });

  it('rejects extra, hidden, symbolic, missing and inherited fields', async () => {
    const packer = createPacker([['value', 'f32']]);
    const reference = await createUniformLayoutReference(packer);
    const hidden = Object.defineProperty({ ...reference }, 'layoutId', {
      enumerable: false,
      value: reference.layoutId,
    });
    const missing: Record<string, unknown> = { ...reference };
    delete missing.layoutId;
    const hash = mock.method(UniformPacker.prototype, 'getLayoutId');
    for (const input of [
      { ...reference, extra: 1 },
      hidden,
      { ...reference, [Symbol('extra')]: 1 },
      missing,
      Object.create(reference),
      null,
      [],
    ]) {
      await assert.rejects(validateUniformLayoutReference(input, packer), /reference/);
    }
    assert.equal(hash.mock.callCount(), 0);
  });

  it('uses concrete prototype APIs rather than executable instance overrides', async () => {
    const packer = createPacker([['value', 'f32']]);
    Object.defineProperty(packer, 'getLayout', {
      get() {
        throw new Error('instance getter executed');
      },
    });
    Object.defineProperty(packer, 'getLayoutId', {
      get() {
        throw new Error('instance getter executed');
      },
    });
    const reference = await createUniformLayoutReference(packer);
    assert.deepEqual(await validateUniformLayoutReference(structuredClone(reference), packer), reference);
    assert.equal('deviceGeneration' in reference, false);
  });
});
