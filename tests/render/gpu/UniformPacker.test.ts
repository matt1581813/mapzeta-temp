import assert from 'node:assert/strict';
import { describe, it, afterEach, mock } from 'node:test';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { ShaderDiagnosticError } from '../../../src/render/gpu/shaders/ShaderDiagnostic.js';

/** Restore external native Web Crypto spies between the migrated assertions. */
afterEach(() => mock.restoreAll());

/**
 * Creates one ordered fixture from explicit [name,type] declarations.
 * @param {Array[]} fields Each pair contains a semantic name and supported type declaration.
 * @param {object} [limits] Constructor CPU size/depth/member limits.
 * @returns {UniformPacker} CPU-only fixture layout and writer.
 */
function createPacker(fields: readonly (readonly [string, unknown])[], limits?: unknown) {
  return new UniformPacker(
    {
      members: fields.map(function ([name, type]) {
        return { name, type };
      }),
    },
    limits
  );
}

/**
 * Extracts the declared field offsets for layout golden assertions.
 * @param {UniformPacker} packer Fixture packer.
 * @returns {number[]} Offsets in explicit field order.
 */
function offsets(packer: UniformPacker) {
  return packer.getLayout().members.map(function (member) {
    return member.offset;
  });
}

/**
 * Constructs a DataView over exactly the returned packed region.
 * @param {Uint8Array} bytes Output block view.
 * @returns {DataView} Reader respecting nonzero output view offsets.
 */
function viewOf(bytes: Uint8Array) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

describe('Renderer/webgpuShader/UniformPacker', function () {
  it('preserves untouched fields when a getter updates a sibling writer', function () {
    const packer = createPacker([
      ['a', 'f32'],
      ['b', 'f32'],
    ]);
    const size = packer.getLayout().blockSize;
    const storage = new Uint8Array(size * 4);
    const first = packer.createIncrementalWriter(storage.subarray(0, size), storage.subarray(size, size * 2));
    const second = packer.createIncrementalWriter(
      storage.subarray(size * 2, size * 3),
      storage.subarray(size * 3)
    );
    first.update({ a: 1, b: 2 });
    second.update({ a: 10, b: 20 });
    const bytes = first.update({
      get a() {
        second.update({ b: 99 });
        return 3;
      },
    });
    const view = viewOf(bytes);
    assert.equal(view.getFloat32(0, true), 3);
    assert.equal(view.getFloat32(4, true), 2);
    assert.equal(viewOf(second.update({})).getFloat32(4, true), 99);
  });

  // Codex, 2026-10-18: one flat view supplies the leading vec4 elements.
  it('packs an array of vectors from a flat prefix view and zero-fills the rest', function () {
    const packer = createPacker([['layers', { kind: 'array', elementType: 'vec4<f32>', length: 3 }]]);
    const writer = packer.createIncrementalWriter();
    const flat = new Float64Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const expected = packer.pack({
      layers: [flat.subarray(0, 4), flat.subarray(4, 8), [0, 0, 0, 0]],
    });
    assert.deepEqual(writer.update({ layers: flat }), expected);
    assert.deepEqual(writer.update({ layers: flat }), expected);
    flat[5] = Number.NaN;
    let failure;
    try {
      writer.update({ layers: flat });
    } catch (error) {
      failure = error;
    }
    assert.equal((failure as ShaderDiagnosticError).diagnostic.path, 'values.layers[1][1]');
    assert.throws(() => writer.update({ layers: new Float64Array(16) }));
  });

  it('incrementally matches full packing including matrix/array padding and signed zero', function () {
    const packer = createPacker([
      ['matrix', 'mat3x3<f32>'],
      ['layers', { kind: 'array', elementType: 'vec4<f32>', length: 2 }],
      ['flag', 'bool'],
    ]);
    const writer = packer.createIncrementalWriter();
    const values = {
      matrix: [1, 2, 3, 4, 5, 6, 7, 8, 9],
      layers: [new Float64Array([0, -0, 1, 2]), [3, 4, 5, 6]],
      flag: true,
    };
    assert.throws(() => writer.update({ flag: false }));
    const target = new Uint8Array(packer.getLayout().blockSize + 16).fill(117);
    assert.deepEqual(writer.update(values, target, 8), packer.pack(values));
    values.matrix[0] = 0.125;
    assert.deepEqual(writer.update({ matrix: values.matrix }, target, 8), packer.pack(values));
    values.layers[0]![1] = 0;
    assert.deepEqual(writer.update({ layers: values.layers }, target, 8), packer.pack(values));
    assert.deepEqual(target.slice(0, 8), new Uint8Array(8).fill(117));
    assert.deepEqual(target.slice(-8), new Uint8Array(8).fill(117));
  });

  it('keeps incremental commits atomic across invalid fields and never borrows output bytes', function () {
    const packer = createPacker([
      ['a', 'vec2<f32>'],
      ['b', 'f32'],
    ]);
    const writer = packer.createIncrementalWriter();
    const values = { a: new Float64Array([1, 2]), b: 3 };
    const expected = packer.pack(values);
    const target = writer.update(values);
    values.a[0] = 999;
    target.fill(255);
    assert.deepEqual(writer.update({}), expected);
    for (const changes of [{ a: [8, 9], b: NaN }, { a: [8, 9], unknown: 1 }, { b: NaN }, { b: NaN }]) {
      assert.throws(() => writer.update(changes, target));
      assert.deepEqual(target, new Uint8Array(target.length).fill(255));
      assert.deepEqual(writer.update({}), expected);
    }
    const getter = {
      get b() {
        throw new Error('must not read');
      },
    };
    assert.throws(() => writer.update(getter));
    assert.throws(() => writer.update({ b: 7 }, new Uint8Array(1)));
    assert.deepEqual(writer.update({}), expected);
    assert.deepEqual(writer.update({ b: -0 }), packer.pack({ a: [1, 2], b: -0 }));
  });

  it('keeps writers independent from each other and the full packer scratch', function () {
    const packer = createPacker([['a', 'vec4<u32>']]);
    const first = packer.createIncrementalWriter();
    const second = packer.createIncrementalWriter();
    const a = first.update({ a: [1, 2, 3, 4] });
    const b = second.update({ a: [5, 6, 7, 8] });
    packer.pack({ a: [9, 10, 11, 12] });
    assert.deepEqual(first.update({}), a);
    assert.deepEqual(second.update({}), b);
    assert.notDeepEqual(a, b);
    assert.throws(() => second.update({ a: [0, 0, 0, -1] }));
    assert.deepEqual(first.update({}), a);
    assert.deepEqual(second.update({}), b);
  });

  it('packs integer vectors without converting their bits through f32', function () {
    const packer = createPacker([
      ['unsigned', 'vec4<u32>'],
      ['signed', 'vec2<i32>'],
    ]);
    const data = viewOf(
      packer.pack({
        unsigned: new Uint32Array([0, 1, 4294967295, 2147483648]),
        signed: new Int32Array([-2147483648, 2147483647]),
      })
    );
    assert.equal(data.getUint32(8, true), 4294967295);
    assert.equal(data.getUint32(12, true), 2147483648);
    assert.equal(data.getInt32(16, true), -2147483648);
    assert.equal(data.getInt32(20, true), 2147483647);
  });

  it('uses own semantic-name fields safely even for prototype-looking names', function () {
    const packer = createPacker([
      ['__proto__', 'f32'],
      ['constructor', 'u32'],
    ]);
    const values = Object.create(null);
    values.__proto__ = 2;
    values.constructor = 3;
    const data = viewOf(packer.pack(values));
    assert.equal(data.getFloat32(0, true), 2);
    assert.equal(data.getUint32(4, true), 3);
  });

  it('rejects detached input and target views at the boundary', function () {
    const packer = createPacker([['vector', 'vec2<f32>']]);
    const input = new Float32Array([1, 2]);
    structuredClone(input, { transfer: [input.buffer] });
    assert.throws(function () {
      packer.pack({ vector: input });
    });
    const output = new Uint8Array(16);
    structuredClone(output, { transfer: [output.buffer] });
    assert.throws(function () {
      packer.pack({ vector: [1, 2] }, output);
    });
  });

  it('matches the eight actual DepthPlane automatic-uniform types without assigning bindings', function () {
    const frame = createPacker([
      ['MZ_view', 'mat4x4<f32>'],
      ['MZ_ellipsoidInverseRadii', 'vec3<f32>'],
    ]);
    const pass = createPacker([
      ['MZ_projection', 'mat4x4<f32>'],
      ['MZ_viewport', 'vec4<f32>'],
      ['MZ_frustumPlanes', 'vec4<f32>'],
      ['MZ_orthographicIn3D', 'f32'],
    ]);
    const draw = createPacker([
      ['MZ_modelView', 'mat4x4<f32>'],
      ['MZ_inverseModelView', 'mat4x4<f32>'],
    ]);
    assert.deepEqual(offsets(frame), [0, 64]);
    assert.deepEqual(offsets(pass), [0, 64, 80, 96]);
    assert.deepEqual(offsets(draw), [0, 64]);
    assert.deepEqual(
      [frame.getLayout().blockSize, pass.getLayout().blockSize, draw.getLayout().blockSize],
      [80, 112, 128]
    );
    const matrix = Float64Array.from({ length: 16 }, function (_, index) {
      return index + 1;
    });
    const values = {
      MZ_orthographicIn3D: 1,
      MZ_frustumPlanes: [4, -4, -6, 6],
      MZ_viewport: [0, 0, 2560, 1440],
      MZ_projection: matrix,
    };
    const bytes = pass.pack(values);
    const data = viewOf(bytes);
    assert.equal(data.getFloat32(60, true), 16);
    assert.equal(data.getFloat32(72, true), 2560);
    assert.equal(data.getFloat32(84, true), -4);
    assert.equal(data.getFloat32(96, true), 1);
    assert.deepEqual(Array.from(bytes.slice(100)), Array(12).fill(0));
  });

  it('uses native vec3 tail space and explicit field order, not record property order', function () {
    const packer = createPacker([
      ['position', 'vec3<f32>'],
      ['factor', 'f32'],
      ['uv', 'vec2<f32>'],
      ['normal', 'vec3<f32>'],
    ]);
    assert.deepEqual(offsets(packer), [0, 12, 16, 32]);
    assert.equal(packer.getLayout().blockSize, 48);
    const data = viewOf(
      packer.pack({
        normal: [7, 8, 9],
        uv: [5, 6],
        factor: 4,
        position: [1, 2, 3],
      })
    );
    assert.equal(data.getFloat32(12, true), 4);
    assert.equal(data.getFloat32(16, true), 5);
    assert.equal(data.getFloat32(32, true), 7);
  });

  it('packs f32/u32/i32/bool with an exact little-endian byte golden', function () {
    const packer = createPacker([
      ['float', 'f32'],
      ['unsigned', 'u32'],
      ['signed', 'i32'],
      ['flag', 'bool'],
    ]);
    assert.deepEqual(
      Array.from(
        packer.pack({
          float: 1.5,
          unsigned: 0x12345678,
          signed: -2,
          flag: true,
        })
      ),
      [0, 0, 192, 63, 120, 86, 52, 18, 254, 255, 255, 255, 1, 0, 0, 0]
    );
    const flagLayout = packer.getLayout().members[3]!.layout;
    assert.ok(flagLayout.kind === 'scalar');
    assert.equal(flagLayout.wgslType, 'u32');
    assert.equal(
      viewOf(
        packer.pack({
          float: -0,
          unsigned: 4294967295,
          signed: -2147483648,
          flag: false,
        })
      ).getUint32(0, true),
      0x80000000
    );
  });

  it('uses native WGSL mat2 column stride 8 rather than a std140 compatibility stride', function () {
    const packer = createPacker([
      ['prefix', 'f32'],
      ['matrix', 'mat2x2<f32>'],
      ['tail', 'f32'],
    ]);
    assert.deepEqual(offsets(packer), [0, 8, 24]);
    const layout = packer.getLayout().members[1]!.layout;
    assert.ok(layout.kind === 'matrix');
    assert.deepEqual([layout.alignment, layout.stride, layout.size], [8, 8, 16]);
    const data = viewOf(packer.pack({ prefix: 5, matrix: [1, 2, 3, 4], tail: 6 }));
    assert.equal(data.getFloat32(8, true), 1);
    assert.equal(data.getFloat32(16, true), 3);
    assert.equal(data.getFloat32(24, true), 6);
  });

  it('writes mat3 columns with explicit zero padding', function () {
    const packer = createPacker([['matrix', 'mat3x3<f32>']]);
    const bytes = packer.pack({
      matrix: new Float64Array([1, 2, 3, 4, 5, 6, 7, 8, 9]),
    });
    assert.deepEqual(Array.from(new Float32Array(bytes.buffer)), [1, 2, 3, 0, 4, 5, 6, 0, 7, 8, 9, 0]);
  });

  for (let columns = 2; columns <= 4; ++columns) {
    for (let rows = 2; rows <= 4; ++rows) {
      it(`packs mat${columns}x${rows} by columns`, function () {
        const packer = createPacker([['matrix', `mat${columns}x${rows}<f32>`]]);
        const values = Array.from({ length: columns * rows }, function (_, index) {
          return index + 1;
        });
        const data = viewOf(packer.pack({ matrix: values }));
        const stride = rows === 2 ? 8 : 16;
        for (let column = 0; column < columns; ++column) {
          for (let row = 0; row < rows; ++row) {
            assert.equal(data.getFloat32(column * stride + row * 4, true), column * rows + row + 1);
          }
        }
      });
    }
  }

  it('requires padded uniform array elements and exposes their exact stride', function () {
    const packer = createPacker([
      ['scalars', { kind: 'array', elementType: 'f32', length: 2 }],
      ['pairs', { kind: 'array', elementType: 'vec2<u32>', length: 2 }],
    ]);
    assert.deepEqual(offsets(packer), [0, 32]);
    assert.equal(packer.getLayout().blockSize, 64);
    const scalarArray = packer.getLayout().members[0]!.layout;
    assert.ok(scalarArray.kind === 'array');
    assert.equal(scalarArray.stride, 16);
    const bytes = packer.pack({
      scalars: new Float32Array([1, 2]),
      pairs: [[3, 4], new Uint32Array([5, 6])],
    });
    const data = viewOf(bytes);
    assert.equal(data.getFloat32(0, true), 1);
    assert.equal(data.getFloat32(16, true), 2);
    assert.equal(data.getUint32(32, true), 3);
    assert.equal(data.getUint32(52, true), 6);
    assert.deepEqual(Array.from(bytes.slice(4, 16)), Array(12).fill(0));
    assert.deepEqual(Array.from(bytes.slice(56, 64)), Array(8).fill(0));
  });

  it('pads nested structures before a following scalar and supports arrays of structs', function () {
    const item = { kind: 'struct', members: [{ name: 'value', type: 'f32' }] };
    const packer = createPacker([
      ['first', 'f32'],
      ['nested', item],
      ['tail', 'f32'],
      ['items', { kind: 'array', elementType: item, length: 2 }],
    ]);
    assert.deepEqual(offsets(packer), [0, 16, 32, 48]);
    assert.equal(packer.getLayout().blockSize, 80);
    const data = viewOf(
      packer.pack({
        first: 1,
        nested: { value: 2 },
        tail: 3,
        items: [{ value: 4 }, { value: 5 }],
      })
    );
    assert.equal(data.getFloat32(16, true), 2);
    assert.equal(data.getFloat32(32, true), 3);
    assert.equal(data.getFloat32(48, true), 4);
    assert.equal(data.getFloat32(64, true), 5);
  });

  it('packs nested arrays using both levels of explicit stride', function () {
    const packer = createPacker([
      [
        'grid',
        {
          kind: 'array',
          length: 2,
          elementType: { kind: 'array', length: 2, elementType: 'u32' },
        },
      ],
    ]);
    const bytes = packer.pack({ grid: [[1, 2], new Uint32Array([3, 4])] });
    const data = viewOf(bytes);
    assert.deepEqual(
      [0, 16, 32, 48].map(function (offset) {
        return data.getUint32(offset, true);
      }),
      [1, 2, 3, 4]
    );
  });

  it('accepts numeric TypedArray subviews and preserves caller-owned input data', function () {
    const packer = createPacker([['vector', 'vec3<f32>']]);
    const source = new Float64Array([99, 1, 2, 3, 88]);
    const bytes = packer.pack({ vector: source.subarray(1, 4) });
    assert.deepEqual(Array.from(new Float32Array(bytes.buffer)), [1, 2, 3, 0]);
    assert.deepEqual(Array.from(source), [99, 1, 2, 3, 88]);
  });

  it('writes only its target view region and leaves prefix/suffix bytes untouched', function () {
    const packer = createPacker([['value', 'f32']]);
    const allBytes = new Uint8Array(64).fill(0xab);
    const target = new Uint8Array(allBytes.buffer, 8, 40);
    const result = packer.pack({ value: 1 }, target, 4);
    assert.equal(result.buffer, allBytes.buffer);
    assert.equal(result.byteOffset, 12);
    assert.equal(result.length, 16);
    assert.deepEqual(Array.from(allBytes.slice(0, 12)), Array(12).fill(0xab));
    assert.deepEqual(Array.from(allBytes.slice(28)), Array(36).fill(0xab));
    assert.deepEqual(Array.from(result.slice(4)), Array(12).fill(0));
  });

  it('never publishes partial values on error and resets private padding after failure', function () {
    const packer = createPacker([
      ['first', 'f32'],
      ['last', 'vec3<f32>'],
    ]);
    const target = new Uint8Array(32).fill(0xab);
    assert.throws(function () {
      packer.pack({ first: 2, last: [3, 4, NaN] }, target);
    });
    assert.deepEqual(Array.from(target), Array(32).fill(0xab));
    const result = packer.pack({ first: 1, last: [2, 3, 4] }, target);
    assert.deepEqual(Array.from(result.slice(4, 16)), Array(12).fill(0));
    assert.equal(viewOf(result).getFloat32(24, true), 4);
  });

  it('returns independent output allocations while reusing internal scratch', function () {
    const packer = createPacker([['value', 'f32']]);
    const first = packer.pack({ value: 1 });
    const second = packer.pack({ value: 2 });
    assert.notEqual(first.buffer, second.buffer);
    assert.equal(viewOf(first).getFloat32(0, true), 1);
    assert.equal(viewOf(second).getFloat32(0, true), 2);
  });

  it('computes dynamic stride from the supplied device alignment instead of hardcoding 256', function () {
    const packer = createPacker([
      ['matrix', 'mat4x4<f32>'],
      ['vector', 'vec3<f32>'],
    ]);
    assert.equal(packer.getDynamicStride(16), 80);
    assert.equal(packer.getDynamicStride(64), 128);
    assert.equal(packer.getDynamicStride(256), 256);
    assert.equal(packer.getDynamicStride(512), 512);
    for (const alignment of [undefined, 0, -1, 3, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER, '256']) {
      assert.throws(function () {
        packer.getDynamicStride(alignment);
      });
    }
  });

  it('deep-freezes captured layout metadata independently of caller edits', function () {
    const input: {
      members: { name: string; type: string | { kind: string; elementType: string; length: number } }[];
    } = {
      members: [
        {
          name: 'array',
          type: { kind: 'array', elementType: 'f32', length: 2 },
        },
      ],
    };
    const packer = new UniformPacker(input);
    const arrayType = input.members[0]!.type;
    assert.ok(typeof arrayType !== 'string');
    arrayType.length = 5;
    input.members.push({ name: 'extra', type: 'i32' });
    const layout = packer.getLayout();
    assert.equal(layout.members.length, 1);
    assert.equal(layout.blockSize, 32);
    assert.equal(Object.isFrozen(layout), true);
    assert.equal(Object.isFrozen(layout.members), true);
    const arrayLayout = layout.members[0]!.layout;
    assert.ok(arrayLayout.kind === 'array');
    assert.equal(Object.isFrozen(arrayLayout.element), true);
    assert.deepEqual(structuredClone(layout), layout);
  });

  it('hashes normalized layout once for concurrent and subsequent readers', async function () {
    const packer = createPacker([['value', 'f32']]);
    const expected = packer.layoutId;
    const digest = mock.method(crypto.subtle, 'digest');
    const results = await Promise.all([packer.getLayoutId(), packer.getLayoutId()]);
    assert.deepEqual(results, [expected, expected]);
    assert.equal(await packer.getLayoutId(), expected);
    assert.equal(digest.mock.callCount(), 0);
  });

  it('hashes explicit field order and logical type identity, not JS record property order', async function () {
    const a = new UniformPacker({
      members: [
        { name: 'a', type: 'f32' },
        { name: 'b', type: 'u32' },
      ],
    });
    const b = new UniformPacker({
      members: [
        { type: 'f32', name: 'a' },
        { type: 'u32', name: 'b' },
      ],
    });
    const swapped = createPacker([
      ['b', 'u32'],
      ['a', 'f32'],
    ]);
    const boolean = createPacker([
      ['a', 'f32'],
      ['b', 'bool'],
    ]);
    assert.equal(await a.getLayoutId(), await b.getLayoutId());
    assert.notEqual(await a.getLayoutId(), await swapped.getLayoutId());
    assert.notEqual(await a.getLayoutId(), await boolean.getLayoutId());
  });

  it('enforces byte/member/depth budgets and rejects cycles without recursive overflow', function () {
    const scalar: readonly (readonly [string, string])[] = [['value', 'f32']];
    assert.equal(createPacker(scalar, { maxByteLength: 16 }).getLayout().blockSize, 16);
    assert.throws(function () {
      createPacker(scalar, { maxByteLength: 15 });
    });
    assert.throws(function () {
      createPacker(
        [
          ['a', 'f32'],
          ['b', 'f32'],
        ],
        { maxMembers: 1 }
      );
    });
    const array: { kind: string; elementType: unknown; length: number } = {
      kind: 'array',
      elementType: 'f32',
      length: 1,
    };
    assert.throws(function () {
      createPacker([['a', array]], { maxDepth: 1 });
    });
    assert.equal(createPacker([['a', array]], { maxDepth: 2 }).getLayout().blockSize, 16);
    array.elementType = array;
    assert.throws(function () {
      createPacker([['cycle', array]]);
    }, /acyclic/u);
    assert.throws(function () {
      createPacker([
        [
          'huge',
          {
            kind: 'array',
            elementType: 'f32',
            length: Number.MAX_SAFE_INTEGER,
          },
        ],
      ]);
    });
    for (const options of [
      null,
      { unknown: 1 },
      { maxDepth: 129 },
      { maxDepth: 0 },
      { maxByteLength: 1.5 },
      { maxMembers: NaN },
    ]) {
      assert.throws(function () {
        createPacker(scalar, options);
      });
    }
  });

  it('rejects descriptor getters, sparse data and invalid layouts without side effects', function () {
    let reads = 0;
    const member = {
      name: 'value',
      get type() {
        ++reads;
        return 'f32';
      },
    };
    const composite = {
      get kind() {
        ++reads;
        return 'array';
      },
      elementType: 'f32',
      length: 1,
    };
    for (const descriptor of [
      null,
      {},
      { members: [] },
      { members: [member] },
      { members: [{ name: 'v', type: composite }] },
      { members: new Array(1) },
      { members: [{ name: 'v', type: 'f32', unknown: 1 }] },
      {
        members: [
          { name: 'v', type: 'f32' },
          { name: 'v', type: 'f32' },
        ],
      },
    ]) {
      assert.throws(function () {
        return new UniformPacker(descriptor);
      });
    }
    assert.equal(reads, 0);
  });

  // Codex, 2026-10-16; unused extra fields are ignored on the write path.
  it('rejects missing fields and wrong shapes', function () {
    const packer = createPacker([['vector', 'vec2<f32>']]);
    for (const data of [
      {},
      { vector: [1] },
      { vector: [1, 2, 3] },
      { vector: { 0: 1, 1: 2, length: 2 } },
      { vector: new DataView(new ArrayBuffer(8)) },
    ]) {
      assert.throws(function () {
        packer.pack(data);
      });
    }
  });

  it('rejects incorrect target and offset before writing any bytes', function () {
    const packer = createPacker([['value', 'f32']]);
    for (const target of [
      null,
      new ArrayBuffer(32),
      new Float32Array(8),
      new Uint8Array(15),
      new Uint8Array(new ArrayBuffer(32), 1, 20),
    ]) {
      assert.throws(function () {
        packer.pack({ value: 1 }, target);
      });
    }
    for (const offset of [-1, 1, 2, 3, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
      assert.throws(function () {
        packer.pack({ value: 1 }, new Uint8Array(32), offset);
      });
    }
    assert.throws(function () {
      packer.pack({ value: 1 }, undefined, 4);
    });
  });

  it('reports the exact nested value failure path and interface category', function () {
    const packer = createPacker([
      ['nested', { kind: 'struct', members: [{ name: 'vector', type: 'vec2<i32>' }] }],
    ]);
    let diagnostic;
    try {
      packer.pack({ nested: { vector: [1, 2.5] } });
    } catch (error) {
      diagnostic = (error as ShaderDiagnosticError).diagnostic;
    }
    assert.partialDeepStrictEqual(diagnostic, {
      category: 'interface',
      code: 'uniform-layout-value',
      path: 'values.nested.vector[1]',
    });
  });

  for (const testCase of [
    {
      type: 'vec4<f32>',
      good: [1, 2, 3, 4],
      bad: [1, 2, Infinity, 4],
      suffix: '[2]',
      message: 'Uniform scalar requires a finite number.',
    },
    {
      type: 'vec4<f32>',
      good: [1, 2, 3, 4],
      bad: [1, 2, 3, 1e40],
      suffix: '[3]',
      message: 'Uniform value overflows f32.',
    },
    {
      type: 'vec4<f32>',
      good: [1, 2, 3, 4],
      bad: ['1', 2, 3, 4],
      suffix: '[0]',
      message: 'Uniform scalar requires a finite number.',
    },
    {
      type: 'vec2<i32>',
      good: [1, 2],
      bad: [1, 2147483648],
      suffix: '[1]',
      message: 'Uniform value is outside the i32 range.',
    },
    {
      type: 'vec2<u32>',
      good: [1, 2],
      bad: [1, -1],
      suffix: '[1]',
      message: 'Uniform value is outside the u32 range.',
    },
    {
      type: 'mat3x3<f32>',
      good: [1, 2, 3, 4, 5, 6, 7, 8, 9],
      bad: [1, 2, 3, 4, 5, 6, 7, 8, NaN],
      suffix: '[8]',
      message: 'Uniform scalar requires a finite number.',
    },
    {
      type: 'bool',
      good: true,
      bad: 1,
      suffix: '',
      message: 'Logical bool requires a JavaScript boolean.',
    },
    {
      type: 'f32',
      good: 1,
      bad: Infinity,
      suffix: '',
      message: 'Uniform scalar requires a finite number.',
    },
  ]) {
    it(`keeps nested scalar error path and atomic target for ${testCase.type}${testCase.suffix}`, function () {
      const packer = createPacker([
        [
          'children',
          {
            kind: 'array',
            length: 2,
            elementType: {
              kind: 'struct',
              members: [{ name: 'value', type: testCase.type }],
            },
          },
        ],
      ]);
      const target = new Uint8Array(packer.getLayout().blockSize).fill(0xa5);
      const before = target.slice();
      const valid = {
        children: [{ value: testCase.good }, { value: testCase.good }],
      };
      const golden = packer.pack(valid).slice();
      let diagnostic;
      try {
        packer.pack({ children: [{ value: testCase.good }, { value: testCase.bad }] }, target);
      } catch (error) {
        diagnostic = (error as ShaderDiagnosticError).diagnostic;
      }
      assert.partialDeepStrictEqual(diagnostic, {
        category: 'interface',
        code: 'uniform-layout-value',
        path: `values.children[1].value${testCase.suffix}`,
        message: testCase.message,
      });
      assert.deepEqual(target, before);
      assert.deepEqual(packer.pack(valid, target), golden);
    });
  }

  for (const type of [
    'f16',
    'vec3f',
    'vec2<bool>',
    'mat3x3<i32>',
    'array<f32,2>',
    'texture_2d<f32>',
    'ptr<uniform,f32>',
    { kind: 'array', elementType: 'f32', length: 0 },
    { kind: 'array', elementType: 'f32' },
    { kind: 'struct', members: [] },
  ]) {
    it(`rejects unsupported uniform type ${JSON.stringify(type)}`, function () {
      assert.throws(function () {
        createPacker([['value', type]]);
      });
    });
  }

  for (const [type, invalid] of [
    ['f32', NaN],
    ['f32', Infinity],
    ['f32', 1e40],
    ['f32', '1'],
    ['u32', -1],
    ['u32', 4294967296],
    ['u32', 1.5],
    ['i32', 2147483648],
    ['i32', -2147483649],
    ['bool', 1],
  ]) {
    it(`rejects invalid ${type} scalar ${String(invalid)}`, function () {
      const packer = createPacker([['value', type]]);
      assert.throws(function () {
        packer.pack({ value: invalid });
      });
    });
  }
});

/** Internal frame writers reuse one byte region and admit their private container structure only once. */
it('prepares a stable private writer without frame-time shape checks or output view creation', () => {
  const packer = createPacker([
    ['matrix', 'mat3x3<f32>'],
    ['vector', 'vec4<u32>'],
    ['flag', 'bool'],
  ]);
  const values = {
    matrix: new Float64Array([1, 2, 3, 4, 5, 6, 7, 8, 9]),
    vector: new Uint32Array([0, 1, 0xffffffff, 0x80000000]),
    flag: true,
  };
  const writer = packer.createPreparedWriter(values);
  const bytes = writer.bytes;
  assert.deepEqual(bytes, packer.pack(values));
  values.matrix[4] = 42;
  values.vector[1] = 99;
  values.flag = false;
  const metadata = mock.method(Object, 'getOwnPropertyDescriptors', () => {
    throw new Error('unexpected frame-time input admission');
  });
  const property = mock.method(Object, 'getOwnPropertyDescriptor', () => {
    throw new Error('unexpected frame-time field admission');
  });
  const array = mock.method(Array, 'isArray', () => {
    throw new Error('unexpected frame-time array admission');
  });
  const typed = mock.method(ArrayBuffer, 'isView', () => {
    throw new Error('unexpected frame-time view admission');
  });
  let first: Uint8Array | undefined;
  let second: Uint8Array | undefined;
  try {
    first = writer.write();
    second = writer.write();
  } finally {
    typed.mock.restore();
    array.mock.restore();
    property.mock.restore();
    metadata.mock.restore();
  }
  assert.equal(first, bytes);
  assert.equal(second, bytes);
  assert.deepEqual(bytes, packer.pack(values));
});

/** Pre-admitted flat vec4 prefixes have fixed input shape; zero-filled remaining elements and padding stay unchanged. */
it('prepares flat-prefix array and nested struct sources for stable frame writes', () => {
  const packer = createPacker([
    ['layers', { kind: 'array', elementType: 'vec4<f32>', length: 3 }],
    [
      'items',
      { kind: 'array', elementType: { kind: 'struct', members: [{ name: 'v', type: 'f32' }] }, length: 2 },
    ],
  ]);
  const values = { layers: new Float64Array([1, 2, 3, 4, 5, 6, 7, 8]), items: [{ v: 9 }, { v: 10 }] };
  const writer = packer.createPreparedWriter(values);
  values.layers[1] = -0;
  values.items[1]!.v = 20;
  assert.deepEqual(writer.write(), packer.pack(values));
});

/** A prepared source cannot contain user callbacks; only the checked public patch writer intentionally supports getters. */
it('rejects accessor-backed prepared sources before executing getters', () => {
  const packer = createPacker([['value', 'f32']]);
  let reads = 0;
  assert.throws(() =>
    packer.createPreparedWriter({
      get value() {
        reads++;
        return 1;
      },
    })
  );
  assert.equal(reads, 0);
});

/** One new unknown field is evaluated once; precise errors do not rerun a getter through a fallback validation pass. */
it('reads an invalid public value getter once while keeping output atomic', () => {
  const packer = createPacker([['value', 'f32']]);
  const target = new Uint8Array(16).fill(255);
  let reads = 0;
  assert.throws(() =>
    packer.pack(
      {
        get value() {
          reads++;
          return NaN;
        },
      },
      target
    )
  );
  assert.equal(reads, 1);
  assert.deepEqual(target, new Uint8Array(16).fill(255));
});

/** Sibling reentry is supported by independent workspaces; recursive reuse of this exact workspace is rejected at the public entry. */
it('rejects same-writer reentry without corrupting committed or caller bytes', () => {
  const packer = createPacker([
    ['a', 'f32'],
    ['b', 'f32'],
  ]);
  const writer = packer.createIncrementalWriter();
  const previous = writer.update({ a: 1, b: 2 });
  const target = new Uint8Array(16).fill(255);
  assert.throws(
    () =>
      writer.update(
        {
          get a() {
            writer.update({ b: 99 });
            return 3;
          },
        },
        target
      ),
    /already updating/
  );
  assert.deepEqual(target, new Uint8Array(16).fill(255));
  assert.deepEqual(writer.update({}), previous);
  assert.throws(
    () =>
      packer.pack(
        {
          get a() {
            packer.pack({ a: 1, b: 2 });
            return 3;
          },
          b: 4,
        },
        target
      ),
    /already updating/
  );
  assert.deepEqual(target, new Uint8Array(16).fill(255));
  assert.deepEqual(packer.pack({ a: 1, b: 2 }), previous);
});

/** A shared backing allocation is supported, but commit/candidate regions cannot overlap their private transaction bytes. */
it('admits disjoint private workspaces and rejects overlapping workspace regions', () => {
  const packer = createPacker([['value', 'f32']]);
  const storage = new Uint8Array(32);
  assert.throws(
    () => packer.createIncrementalWriter(storage.subarray(0, 16), storage.subarray(4, 20)),
    /disjoint/
  );
  assert.doesNotThrow(() =>
    packer.createIncrementalWriter(storage.subarray(0, 16), storage.subarray(16, 32)).update({ value: 1 })
  );
});

/** Pre-admitted composite sources cover matrices and nested scalar arrays with the same native ABI as checked packing. */
it('prepares arrays of matrices and nested scalar arrays', () => {
  const packer = createPacker([
    ['matrices', { kind: 'array', elementType: 'mat2x2<f32>', length: 2 }],
    ['grid', { kind: 'array', length: 2, elementType: { kind: 'array', length: 2, elementType: 'u32' } }],
  ]);
  const values = {
    matrices: [new Float64Array([1, 2, 3, 4]), new Float64Array([5, 6, 7, 8])],
    grid: [
      [1, 2],
      [3, 4],
    ],
  };
  const writer = packer.createPreparedWriter(values);
  values.matrices[1]![3] = 16;
  values.grid[0]![1] = 42;
  assert.deepEqual(writer.write(), packer.pack(values));
});

/** Initial private-source admission is atomic even with a provided output; prepared writes then reuse only their reserved subview. */
it('keeps prepared admission atomic and preserves output prefix and suffix', () => {
  const packer = createPacker([['value', 'vec2<f32>']]);
  const storage = new Uint8Array(64).fill(123);
  const target = storage.subarray(8, 48);
  assert.throws(() => packer.createPreparedWriter({ value: [1, NaN] }, target));
  assert.deepEqual(storage, new Uint8Array(64).fill(123));
  const values = { value: new Float64Array([1, 2]) };
  const writer = packer.createPreparedWriter(values, target);
  values.value[1] = 5;
  assert.equal(writer.write(), writer.bytes);
  assert.equal(writer.bytes.byteOffset, 8);
  assert.equal(writer.bytes.byteLength, 16);
  assert.deepEqual(writer.bytes, packer.pack(values));
  assert.deepEqual(storage.subarray(0, 8), new Uint8Array(8).fill(123));
  assert.deepEqual(storage.subarray(24), new Uint8Array(40).fill(123));
});
