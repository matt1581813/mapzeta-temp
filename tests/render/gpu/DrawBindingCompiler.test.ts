import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { Matrix4 } from '@cesium/core';
import { DrawBindingCompiler } from '../../../src/render/gpu/shaders/DrawBindingCompiler.js';
import type { DrawBindingBackend } from '../../../src/render/gpu/shaders/DrawBindingCompiler.js';
import { BindGroupCache } from '../../../src/render/gpu/shaders/BindGroupCache.js';
import { BindGroupLayoutCache } from '../../../src/render/gpu/shaders/BindGroupLayoutCache.js';
import { GpuResourceRegistry } from '../../../src/render/gpu/GpuResourceRegistry.js';
import { UniformPageSet } from '../../../src/render/gpu/UniformPageSet.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import { createUniformLayoutReference } from '../../../src/render/gpu/uniforms/createUniformLayoutReference.js';
import { SurfacePassBindings } from '../../../src/render/pipeline/SurfacePassBindings.js';

/** Restore preparation probes without replacing production algorithms. */
afterEach(() => mock.restoreAll());

/** Only native factories, GPU identities and queue upload effects are doubled. */
class Backend implements DrawBindingBackend {
  deviceGeneration = 11;
  destroyed = false;
  creates = 0;
  failUpload = false;
  readonly writes: { buffer: GPUBuffer; offset: number; bytes: Uint8Array }[] = [];
  readonly descriptors: GPUBindGroupDescriptor[] = [];
  readonly resources = new GpuResourceRegistry(11, (reference) =>
    this.bindGroups.invalidateResource(reference)
  );
  readonly bindGroups = new BindGroupCache({ backend: this });
  readonly layouts = new BindGroupLayoutCache({ backend: this });
  readonly device = {
    limits: {
      minUniformBufferOffsetAlignment: 256,
      minStorageBufferOffsetAlignment: 256,
      maxUniformBufferBindingSize: 65536,
      maxBufferSize: 1048576,
    },
    queue: {
      /** Native writeBuffer copies bytes immediately; no page/packing algorithm lives in this double. */
      writeBuffer: (
        buffer: GPUBuffer,
        offset: number,
        data: Uint8Array<ArrayBuffer>,
        dataOffset: number,
        size: number
      ): void => {
        if (this.failUpload) {
          throw new Error('upload rejected');
        }
        this.writes.push({ buffer, offset, bytes: data.slice(dataOffset, dataOffset + size) });
      },
    },
  };
  /** Native opaque layout identity only. */
  createBindGroupLayout(): GPUBindGroupLayout {
    return {} as GPUBindGroupLayout;
  }
  /** Native pipeline layout is independent of this binding contract. */
  createPipelineLayout(): GPUPipelineLayout {
    return {} as GPUPipelineLayout;
  }
  /** Preserve the actual native descriptor produced by the product cache. */
  createBindGroup(descriptor: GPUBindGroupDescriptor): GPUBindGroup | Promise<GPUBindGroup> {
    this.creates++;
    this.descriptors.push(descriptor);
    return { label: descriptor.label ?? '' } as GPUBindGroup;
  }
  /** Register the allocation through the actual ownership registry. */
  createUniformBuffer(size: number, label: string): GPUBuffer {
    const buffer = { size, label } as GPUBuffer;
    this.resources.registerBuffer(buffer, size, 64 | 8);
    return buffer;
  }
  /** Physical retirement is a native boundary; the actual registry revokes dependent bindings. */
  releaseUniformBuffer(buffer: GPUBuffer): void {
    this.resources.retireResource(buffer);
  }
  /** Page-set single-binding groups are not needed by the combined-binding consumer. */
  createUniformBindGroup(): GPUBindGroup {
    return {} as GPUBindGroup;
  }
}

/**
 * @param kind Original semantic fixture.
 * @returns Real packer/pages/layout/cache/registry inputs on one native boundary double.
 */
async function inputs(kind: 'uniform' | 'matrix' | 'texture' | 'storage' | 'empty' = 'texture') {
  const backend = new Backend();
  const packer = new UniformPacker({
    members: [
      { name: kind === 'matrix' ? 'MZ_view' : 'u_value', type: kind === 'matrix' ? 'mat4x4<f32>' : 'f32' },
    ],
  });
  const pages = new UniformPageSet({
    owner: backend,
    blockSize: packer.getLayout().blockSize,
    label: 'draw spec',
    pageSlots: 4,
  });
  const empty = await backend.layouts.getOrCreate({ entries: [] });
  const active = await backend.layouts.getOrCreate({
    entries:
      kind === 'texture'
        ? [
            {
              binding: 0,
              visibility: 2,
              texture: { sampleType: 'float', viewDimension: '2d', multisampled: false },
            },
          ]
        : kind === 'storage'
          ? [{ binding: 0, visibility: 2, buffer: { type: 'read-only-storage', hasDynamicOffset: true } }]
          : kind === 'empty'
            ? []
            : [
                {
                  binding: 0,
                  visibility: 1,
                  buffer: {
                    type: 'uniform',
                    hasDynamicOffset: true,
                    minBindingSize: packer.getLayout().blockSize,
                  },
                },
              ],
  });
  const parent = {} as GPUTexture;
  const view = { label: 'view' } as GPUTextureView;
  backend.resources.registerTexture(parent);
  const texture = backend.resources.registerTextureView(parent, view);
  const storage = backend.resources.registerBuffer({ size: 64 } as GPUBuffer, 64, 128);
  const index = kind === 'texture' ? 2 : kind === 'storage' ? 3 : 0;
  const name = kind === 'texture' ? 'color' : kind === 'storage' ? 'records' : 'block';
  const groups = [0, 1, 2, 3].map((group) => ({
    layout: group === index ? active : empty,
    bindings:
      group === index && kind !== 'empty'
        ? [{ binding: 0, name, ...(kind === 'uniform' || kind === 'matrix' ? { packer } : {}) }]
        : [],
  }));
  return { backend, packer, pages, empty, active, parent, texture, storage, groups };
}

/**
 * @param f Real resource/layout fixtures.
 * @returns A resource-only preparation request.
 */
function textureRequest(f: Awaited<ReturnType<typeof inputs>>) {
  return { resources: { color: { resource: f.texture } } };
}

describe('versioned private uniform sources', () => {
  it('shares one numeric writer across programs while retaining retry, overwrite and retired-slot checks', async () => {
    const f = await inputs('uniform');
    const creator = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const peer = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const slot = f.pages.allocate();
    const values = { u_value: 3.5 };
    const revision = { value: 0 };
    let packs = 0;
    const prepare = f.packer.createPreparedWriter;
    const factories = mock.method(f.packer, 'createPreparedWriter', (input: unknown, target?: unknown) => {
      const writer = prepare.call(f.packer, input, target);
      return {
        bytes: writer.bytes,
        write() {
          packs++;
          return writer.write();
        },
      };
    });
    const source = creator.prepareUniform('block', { pages: f.pages, slot, values, revision });
    const first = await creator.prepare({ uniforms: { block: source } });
    const second = await peer.prepare({ uniforms: { block: source } });
    assert.equal(factories.mock.callCount(), 1);
    f.pages.beginFrame();
    for (let component = 0; component < 197; component++) {
      first.writeUniforms();
      second.writeUniforms();
    }
    assert.equal(packs, 1);
    f.backend.failUpload = true;
    assert.throws(() => f.pages.flush(), /upload rejected/);
    f.pages.endFrame(false);
    creator.destroy();
    f.backend.failUpload = false;
    f.pages.beginFrame();
    assert.throws(() => first.writeUniforms(), /released/);
    second.writeUniforms();
    assert.equal(packs, 1, 'a surviving program reuses source bytes after the creator retires');
    assert.equal(f.pages.flush().calls, 1, 'the failed upload still retries');
    f.pages.endFrame(true);
    f.pages.beginFrame();
    second.writeUniforms();
    assert.equal(f.pages.flush().calls, 0);
    values.u_value = 4.5;
    revision.value++;
    assert.throws(() => second.writeUniforms(), /separate value snapshot/);
    f.pages.endFrame(false);
    f.pages.beginFrame();
    second.writeUniforms();
    assert.equal(packs, 3, 'a rejected in-frame overwrite must not commit the packed revision');
    f.pages.flush();
    assert.equal(new DataView(f.backend.writes.at(-1)!.bytes.buffer).getFloat32(0, true), 4.5);
    f.pages.release(slot);
    assert.throws(() => second.writeUniforms(), /retired/);
    f.pages.endFrame(false);
    peer.destroy();
    f.pages.destroy();
  });

  it('admits equivalent shared schemas but rejects a different schema, owner, copy or retired slot at preparation', async () => {
    const f = await inputs('matrix');
    const creator = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const slot = f.pages.allocate();
    const source = creator.prepareUniform('block', {
      pages: f.pages,
      slot,
      values: { MZ_view: Matrix4.toArray(Matrix4.IDENTITY) },
      revision: { value: 0 },
    });
    const equivalent = new UniformPacker({ members: [{ name: 'MZ_view', type: 'mat4x4<f32>' }] });
    const different = new UniformPacker({ members: [{ name: 'other', type: 'mat4x4<f32>' }] });
    const make = (packer: UniformPacker) =>
      DrawBindingCompiler.create(f.backend, {
        groups: f.groups.map((group, index) =>
          index === 0 ? { layout: group.layout, bindings: [{ binding: 0, name: 'block', packer }] } : group
        ),
      });
    const peer = await make(equivalent);
    const mismatch = await make(different);
    const foreign = await inputs('matrix');
    const otherOwner = await DrawBindingCompiler.create(foreign.backend, { groups: foreign.groups });
    await peer.prepare({ uniforms: { block: source } });
    await assert.rejects(mismatch.prepare({ uniforms: { block: source } }), /prepared source/);
    await assert.rejects(otherOwner.prepare({ uniforms: { block: source } }), /prepared source/);
    await assert.rejects(peer.prepare({ uniforms: { block: { ...source } } }));
    const forged = Object.create(Object.getPrototypeOf(source)) as unknown;
    await assert.rejects(peer.prepare({ uniforms: { block: forged } }), TypeError);
    assert.throws(() => creator.prepareUniform('missing', {}), /absent/);
    f.pages.release(slot);
    await assert.rejects(peer.prepare({ uniforms: { block: source } }), /retired/);
    for (const compiler of [creator, peer, mismatch, otherOwner]) {
      compiler.destroy();
    }
    f.pages.destroy();
    foreign.pages.destroy();
  });

  it('keeps nonversioned shared sources mutable between frames without hiding an encoded overwrite', async () => {
    const f = await inputs('uniform');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const slot = f.pages.allocate();
    const values = { u_value: 1 };
    const source = compiler.prepareUniform('block', { pages: f.pages, slot, values });
    const a = await compiler.prepare({ uniforms: { block: source } });
    const b = await compiler.prepare({ uniforms: { block: source } });
    f.pages.beginFrame();
    a.writeUniforms();
    values.u_value = 2;
    assert.throws(() => b.writeUniforms(), /separate value snapshot/);
    f.pages.endFrame(false);
    f.pages.beginFrame();
    b.writeUniforms();
    f.pages.flush();
    assert.equal(new DataView(f.backend.writes.at(-1)!.bytes.buffer).getFloat32(0, true), 2);
    f.pages.endFrame(true);
    compiler.destroy();
    f.pages.release(slot);
    f.pages.destroy();
  });

  it('packs once per actual value revision and preserves static reuse, abort retry and overwrite rejection', async () => {
    const f = await inputs('uniform');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const slot = f.pages.allocate();
    const values = { u_value: 3.5 };
    const revision = { value: 0 };
    let packs = 0;
    const prepare = f.packer.createPreparedWriter;
    mock.method(f.packer, 'createPreparedWriter', (source: unknown, target?: unknown) => {
      const writer = prepare.call(f.packer, source, target);
      return {
        bytes: writer.bytes,
        write() {
          packs++;
          return writer.write();
        },
      };
    });
    const draw = await compiler.prepare({ uniforms: { block: { pages: f.pages, slot, values, revision } } });
    f.pages.beginFrame();
    for (let range = 0; range < 12; range++) {
      draw.writeUniforms();
    }
    assert.equal(packs, 1);
    assert.equal(f.pages.flush().calls, 1);
    f.pages.endFrame(false);
    f.pages.beginFrame();
    draw.writeUniforms();
    assert.equal(packs, 1, 'aborted submission retains packed bytes');
    assert.equal(f.pages.flush().calls, 1, 'aborted upload still retries');
    f.pages.endFrame(true);
    f.pages.beginFrame();
    draw.writeUniforms();
    assert.equal(packs, 1);
    assert.equal(f.pages.flush().calls, 0, 'unchanged frame still registers use without uploading');
    values.u_value = 4.5;
    revision.value++;
    assert.throws(() => draw.writeUniforms(), /separate value snapshot/);
    f.pages.endFrame(false);
    f.pages.beginFrame();
    draw.writeUniforms();
    assert.equal(packs, 3, 'failed write must not publish its revision');
    f.pages.flush();
    assert.equal(new DataView(f.backend.writes.at(-1)!.bytes.buffer).getFloat32(0, true), 4.5);
    f.pages.endFrame(true);
    compiler.release(draw);
    f.pages.release(slot);
    compiler.destroy();
    f.pages.destroy();
  });

  it('reuses packed bytes after a native upload failure but rejects a retired reused slot', async () => {
    const f = await inputs('uniform');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const slot = f.pages.allocate();
    const draw = await compiler.prepare({
      uniforms: { block: { pages: f.pages, slot, values: { u_value: 9 }, revision: { value: 0 } } },
    });
    f.pages.beginFrame();
    draw.writeUniforms();
    f.backend.failUpload = true;
    assert.throws(() => f.pages.flush(), /upload rejected/);
    f.pages.endFrame(false);
    f.backend.failUpload = false;
    f.pages.beginFrame();
    draw.writeUniforms();
    assert.equal(f.pages.flush().calls, 1);
    f.pages.endFrame(true);
    f.pages.beginFrame();
    f.pages.release(slot);
    assert.throws(() => draw.writeUniforms(), /retired/);
    f.pages.endFrame(false);
    compiler.release(draw);
    compiler.destroy();
    f.pages.destroy();
  });

  it('admits revision tokens once and rejects accessors without reading them', async () => {
    const f = await inputs('uniform');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const slot = f.pages.allocate();
    let reads = 0;
    for (const revision of [
      { value: -1 },
      { value: NaN },
      {
        get value() {
          reads++;
          return 0;
        },
      },
    ]) {
      await assert.rejects(
        compiler.prepare({
          uniforms: { block: { pages: f.pages, slot, values: { u_value: 1 }, revision } },
        })
      );
    }
    assert.equal(reads, 0);
    compiler.destroy();
    f.pages.release(slot);
    f.pages.destroy();
  });
});

describe('DrawBindingCompiler: original behavior and documented API adaptations', () => {
  it('original binding indices and semantic names remain unique at actual association', async () => {
    const f = await inputs('empty');
    const layout = await f.backend.layouts.getOrCreate({
      entries: [
        { binding: 0, visibility: 2, sampler: {} },
        { binding: 2, visibility: 2, sampler: {} },
      ],
    });
    const groups = [
      {
        layout,
        bindings: [
          { binding: 0, name: 'first' },
          { binding: 0, name: 'second' },
        ],
      },
      ...f.groups.slice(1),
    ];
    await assert.rejects(DrawBindingCompiler.create(f.backend, { groups }), /indices must be distinct/);
    groups[0]!.bindings = [
      { binding: 0, name: 'same' },
      { binding: 2, name: 'same' },
    ];
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, { groups }),
      /semantic names must be distinct/
    );
    assert.equal(f.backend.creates, 0);
    f.pages.destroy();
  });

  it('original four scope roles use ordered groups and reject legacy scope overrides or omissions', async () => {
    const f = await inputs('empty');
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, { groups: f.groups.slice(1) }),
      /four ordered/
    );
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, {
        groups: [{ ...f.groups[0], scope: 'draw' }, ...f.groups.slice(1)],
      }),
      /unsupported field scope/
    );
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    assert.equal(compiler.layouts.length, 4);
    assert.equal(Object.isFrozen(compiler.layouts), true);
    assert.deepEqual(
      compiler.layouts,
      f.groups.map((group) => group.layout)
    );
    compiler.destroy();
    f.pages.destroy();
  });

  it('original group and nested semantic getters are rejected without execution at the unknown boundary', async () => {
    const f = await inputs('texture');
    let reads = 0;
    const binding = {
      binding: 0,
      get name() {
        reads++;
        return 'color';
      },
    };
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, {
        groups: [...f.groups.slice(0, 2), { layout: f.active, bindings: [binding] }, f.groups[3]],
      }),
      /enumerable data field/
    );
    const group = {
      get layout() {
        reads++;
        return f.active;
      },
      bindings: [{ binding: 0, name: 'color' }],
    };
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, { groups: [...f.groups.slice(0, 2), group, f.groups[3]] }),
      /enumerable data field/
    );
    assert.equal(reads, 0);
    assert.equal(f.backend.creates, 0);
    f.pages.destroy();
  });

  it('original semantic declaration order is captured before awaits without a second interface Manifest', async () => {
    const f = await inputs('empty');
    const layout = await f.backend.layouts.getOrCreate({
      entries: [
        { binding: 2, visibility: 2, sampler: {} },
        { binding: 0, visibility: 2, sampler: {} },
      ],
    });
    const bindings = [
      { binding: 2, name: 'second' },
      { binding: 0, name: 'first' },
    ];
    const groups = [{ layout, bindings }, ...f.groups.slice(1)];
    const pending = DrawBindingCompiler.create(f.backend, { groups });
    bindings[0]!.name = 'first';
    groups.reverse();
    const compiler = await pending;
    assert.equal(compiler.layouts[0], layout);
    assert.equal(compiler.layouts.length, 4);
    assert.deepEqual(
      compiler.layouts[0]!.descriptor.entries.map((entry) => entry.binding),
      [0, 2]
    );
    compiler.destroy();
    f.pages.destroy();
  });

  it('original aggregate malformed group resource and visibility inputs fail at the actual semantic boundary', async () => {
    const f = await inputs('texture');
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, { groups: f.groups.slice(0, 1) }),
      /four ordered/
    );
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, {
        groups: [
          { layout: f.empty, bindings: [] },
          { layout: f.empty, bindings: [] },
        ],
      }),
      /four ordered/
    );
    for (const extra of [{ kind: 'bad' }, { visibility: ['ray'] }]) {
      await assert.rejects(
        DrawBindingCompiler.create(f.backend, {
          groups: [
            ...f.groups.slice(0, 2),
            { layout: f.active, bindings: [{ binding: 0, name: 'color', ...extra }] },
            f.groups[3],
          ],
        }),
        /unsupported field/
      );
    }
    assert.equal(f.backend.creates, 0);
    f.pages.destroy();
  });
  it('retains one lease for empty groups across compiled binding sets', async () => {
    const f = await inputs();
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const get = mock.method(f.backend.bindGroups, 'getOrCreate');
    const first = await compiler.prepare(textureRequest(f));
    const second = await compiler.prepare(textureRequest(f));
    // Real equal empty layout descriptors now have one native identity: one empty + two resource requests.
    assert.equal(get.mock.callCount(), 3);
    assert.equal(f.backend.creates, 2);
    for (const index of [0, 1, 3]) {
      assert.equal(first.records[index], second.records[index]);
    }
    assert.equal(compiler.release(first), true);
    assert.equal(compiler.release(second), true);
    const key = first.records[0]!.key;
    assert.equal(f.backend.bindGroups.getReferenceCount(key), 1);
    compiler.destroy();
    assert.equal(f.backend.bindGroups.getReferenceCount(key), 0);
  });

  it('deduplicates empty-group acquisition across concurrent compiles', async () => {
    const f = await inputs();
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const get = mock.method(f.backend.bindGroups, 'getOrCreate');
    const [first, second] = await Promise.all([
      compiler.prepare({ ...textureRequest(f), label: 'concurrent' }),
      compiler.prepare({ ...textureRequest(f), label: 'concurrent' }),
    ]);
    assert.equal(get.mock.callCount(), 3);
    for (const index of [0, 1, 3]) {
      assert.equal(first.records[index], second.records[index]);
    }
    assert.equal(f.backend.descriptors[0]!.label, 'concurrent:group0');
    assert.equal(compiler.release(first), true);
    assert.equal(compiler.release(second), true);
    compiler.destroy();
  });

  it('reacquires empty leases after the bind-group cache is cleared', async () => {
    const f = await inputs();
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const first = await compiler.prepare(textureRequest(f));
    f.backend.bindGroups.clear();
    const second = await compiler.prepare(textureRequest(f));
    for (const index of [0, 1, 3]) {
      assert.notEqual(first.records[index], second.records[index]);
    }
    assert.equal(compiler.release(first), true);
    assert.equal(f.backend.bindGroups.getReferenceCount(second.records[0]!.key), 1);
    assert.equal(compiler.release(second), true);
    compiler.destroy();
  });

  it('captures original immutable layout identities once at compiler preparation', async () => {
    const f = await inputs('empty');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const layouts = compiler.layouts;
    const first = await compiler.prepare({});
    const second = await compiler.prepare({});
    assert.equal(compiler.layouts, layouts);
    assert.equal(Object.isFrozen(layouts), true);
    assert.deepEqual(first.records, second.records);
    compiler.release(first);
    compiler.release(second);
    compiler.destroy();
  });

  it('rejects mutable/copied layout records instead of caching their digest claims', async () => {
    const f = await inputs('empty');
    f.groups[0]!.layout = { ...f.empty, key: 'invalid' };
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, { groups: Object.freeze(f.groups) }),
      /original prepared layout/
    );
    assert.equal(f.backend.creates, 0);
  });

  it('rejects frozen accessor slots without executing them', async () => {
    const f = await inputs('empty');
    let reads = 0;
    Object.defineProperty(f.groups, 0, {
      get() {
        reads++;
        return f.groups[1];
      },
    });
    Object.freeze(f.groups);
    await assert.rejects(DrawBindingCompiler.create(f.backend, { groups: f.groups }), /data/);
    assert.equal(reads, 0);
    assert.equal(f.backend.creates, 0);
  });

  it('still resolves retired resources after retaining immutable layout proofs', async () => {
    const f = await inputs();
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const first = await compiler.prepare(textureRequest(f));
    f.backend.resources.retireTexture(f.parent);
    await assert.rejects(compiler.prepare(textureRequest(f)), /retired or foreign/);
    assert.throws(() => first.setBindGroups({ setBindGroup() {} }), /retired/);
    compiler.release(first);
    compiler.destroy();
  });

  it('packs uniform values and reuses the bind group across 0/256 dynamic addresses', async () => {
    const f = await inputs('uniform');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const firstSlot = f.pages.allocate();
    const secondSlot = f.pages.allocate();
    const first = await compiler.prepare({
      uniforms: { block: { pages: f.pages, slot: firstSlot, values: { u_value: 3.5 } } },
    });
    const second = await compiler.prepare({
      uniforms: { block: { pages: f.pages, slot: secondSlot, values: { u_value: 4.5 } } },
    });
    assert.equal(f.pages.slotCount, 2);
    assert.deepEqual(first.bindGroups[0]!.dynamicOffsets, [0]);
    assert.deepEqual(second.bindGroups[0]!.dynamicOffsets, [256]);
    assert.equal(first.records[0], second.records[0]);
    assert.equal(f.backend.creates, 2);
    f.pages.beginFrame();
    first.writeUniforms();
    second.writeUniforms();
    f.pages.flush();
    f.pages.endFrame(true);
    // Existing pages coalesce adjacent dirty slots into one native upload, preserving both complete values.
    assert.equal(f.backend.writes.length, 1);
    const upload = f.backend.writes[0]!;
    assert.equal(upload.buffer, firstSlot.buffer);
    assert.equal(upload.offset, 0);
    assert.equal(upload.bytes.byteLength, 272);
    const view = new DataView(upload.bytes.buffer, upload.bytes.byteOffset, upload.bytes.byteLength);
    assert.equal(view.getFloat32(0, true), 3.5);
    assert.equal(view.getFloat32(256, true), 4.5);
    assert.equal(compiler.release(first), true);
    assert.equal(compiler.release(first), false);
    assert.equal(compiler.release(second), true);
    compiler.destroy();
    f.pages.release(firstSlot);
    f.pages.release(secondSlot);
    f.pages.destroy();
  });

  it('reads the original automatic view semantic through an explicit stable numeric source', async () => {
    const f = await inputs('matrix');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const slot = f.pages.allocate();
    const view = new Array<number>(16).fill(0);
    Matrix4.pack(Matrix4.IDENTITY, view);
    const draw = await compiler.prepare({
      uniforms: { block: { pages: f.pages, slot, values: { MZ_view: view } } },
    });
    f.pages.beginFrame();
    draw.writeUniforms();
    f.pages.flush();
    f.pages.endFrame(true);
    assert.deepEqual(draw.bindGroups[0]!.dynamicOffsets, [0]);
    assert.equal(new DataView(f.backend.writes[0]!.bytes.buffer).getFloat32(0, true), 1);
    compiler.release(draw);
    compiler.destroy();
    f.pages.release(slot);
  });

  it('rejects missing uniform blocks and required resources without implicit defaults', async () => {
    const f = await inputs('uniform');
    const uniform = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    await assert.rejects(uniform.prepare({ uniforms: {} }), /Uniform block block is required/);
    uniform.destroy();
    const t = await inputs();
    const texture = await DrawBindingCompiler.create(t.backend, { groups: t.groups });
    await assert.rejects(
      texture.prepare({ resources: {}, defaultResources: { color: { resource: t.texture } } }),
      /Resource color is required/
    );
    texture.destroy();
  });

  it('uses a default resource only for an explicitly audited optional semantic', async () => {
    const f = await inputs();
    const compiler = await DrawBindingCompiler.create(f.backend, {
      groups: f.groups,
      optionalResourceSemantics: ['color'],
    });
    const draw = await compiler.prepare({ defaultResources: { color: { resource: f.texture } } });
    assert.equal(draw.records[2]!.bindings[0]!.resource.resource, f.texture.resource);
    compiler.release(draw);
    compiler.destroy();
  });

  it('rejects a uniform layout mismatch before creating binding resources', async () => {
    const f = await inputs('uniform');
    const reference = await createUniformLayoutReference(f.packer);
    const groups = f.groups.map((group, index) =>
      index === 0
        ? {
            ...group,
            bindings: [
              {
                binding: 0,
                name: 'block',
                packer: f.packer,
                uniformLayoutReference: { ...reference, blockSize: 32, layoutId: '0'.repeat(64) },
              },
            ],
          }
        : group
    );
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, { groups }),
      /uniformLayoutReference.*blockSize/
    );
    assert.equal(f.backend.creates, 0);
  });

  /** Original Manifest minimum-size assertion:an explicit79-byte lower bound cannot certify the complete80-byte Packer ABI. */
  it('rejects an explicit uniform minimum smaller than its complete Packer block', async () => {
    const f = await inputs('uniform');
    const packer = new UniformPacker({
      members: [
        { name: 'projection', type: 'mat4x4<f32>' },
        { name: 'viewport', type: 'vec4<f32>' },
      ],
    });
    const layout = await f.backend.layouts.getOrCreate({
      entries: [{ binding: 0, visibility: 1, buffer: { type: 'uniform', minBindingSize: 79 } }],
    });
    const groups = [{ layout, bindings: [{ binding: 0, name: 'frame', packer }] }, ...f.groups.slice(1)];
    await assert.rejects(DrawBindingCompiler.create(f.backend, { groups }), /minBindingSize.*blockSize/);
    assert.equal(f.backend.creates, 0);
  });

  /** Original zero/deferred and complete80-byte declarations preserve distinct native identities and upload the same complete real block. */
  it('preserves deferred zero and complete explicit uniform minimums through actual packing and pages', async () => {
    const f = await inputs('uniform');
    const packer = new UniformPacker({
      members: [
        { name: 'projection', type: 'mat4x4<f32>' },
        { name: 'viewport', type: 'vec4<f32>' },
      ],
    });
    const keys: string[] = [];
    for (const minBindingSize of [0, 80]) {
      const layout = await f.backend.layouts.getOrCreate({
        entries: [
          {
            binding: 0,
            visibility: 1,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize },
          },
        ],
      });
      const pages = new UniformPageSet({ owner: f.backend, blockSize: 80, label: 'original frame ABI' });
      const slot = pages.allocate();
      const values = { projection: new Float64Array(Matrix4.IDENTITY), viewport: [3.5, 4.5, 640, 360] };
      const compiler = await DrawBindingCompiler.create(f.backend, {
        groups: [{ layout, bindings: [{ binding: 0, name: 'frame', packer }] }, ...f.groups.slice(1)],
      });
      const draw = await compiler.prepare({ uniforms: { frame: { pages, slot, values } } });
      keys.push(layout.key);
      assert.equal(layout.descriptor.entries[0]!.buffer!.minBindingSize, minBindingSize);
      pages.beginFrame();
      draw.writeUniforms();
      pages.flush();
      pages.endFrame(true);
      assert.deepEqual(f.backend.writes.at(-1)!.bytes, packer.pack(values));
      assert.equal(f.backend.writes.at(-1)!.bytes.length, 80);
      compiler.release(draw);
      compiler.destroy();
      pages.release(slot);
      pages.destroy();
    }
    assert.notEqual(keys[0], keys[1]);
  });

  /** Native metadata can capture96 bytes,but this API's actual slot binds80;the original oversized-binding rejection remains necessary. */
  it('captures a larger native minimum but rejects a consumer slot that cannot supply it', async () => {
    const f = await inputs('uniform');
    const packer = new UniformPacker({
      members: [
        { name: 'projection', type: 'mat4x4<f32>' },
        { name: 'viewport', type: 'vec4<f32>' },
      ],
    });
    const layout = await f.backend.layouts.getOrCreate({
      entries: [{ binding: 0, visibility: 1, buffer: { type: 'uniform', minBindingSize: 96 } }],
    });
    assert.equal(layout.descriptor.entries[0]!.buffer!.minBindingSize, 96);
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, {
        groups: [{ layout, bindings: [{ binding: 0, name: 'frame', packer }] }, ...f.groups.slice(1)],
      }),
      /blockSize/
    );
    assert.equal(f.backend.creates, 0);
  });

  /** Original uniform-reference requirement is a concretePacker association here;both derived and explicit summaries feed the same real complete80-byte slot path. */
  it('derives a uniform reference from the actual Packer and matches explicit reference uploads', async () => {
    const f = await inputs('uniform');
    const packer = new UniformPacker({
      members: [
        { name: 'projection', type: 'mat4x4<f32>' },
        { name: 'viewport', type: 'vec4<f32>' },
      ],
    });
    const reference = await createUniformLayoutReference(packer);
    const layout = await f.backend.layouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 1,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 80 },
        },
      ],
    });
    const pages = new UniformPageSet({ owner: f.backend, blockSize: 80, label: 'reference paths' });
    const firstSlot = pages.allocate();
    const secondSlot = pages.allocate();
    const implicit = await DrawBindingCompiler.create(f.backend, {
      groups: [{ layout, bindings: [{ binding: 0, name: 'frame', packer }] }, ...f.groups.slice(1)],
    });
    const explicit = await DrawBindingCompiler.create(f.backend, {
      groups: [
        { layout, bindings: [{ binding: 0, name: 'frame', packer, uniformLayoutReference: reference }] },
        ...f.groups.slice(1),
      ],
    });
    const firstValues = { projection: new Float64Array(Matrix4.IDENTITY), viewport: [1.25, 2.5, 640, 360] };
    const secondValues = { projection: new Float64Array(Matrix4.IDENTITY), viewport: [3.75, 4.5, 800, 600] };
    const a = await implicit.prepare({
      uniforms: { frame: { pages, slot: firstSlot, values: firstValues } },
    });
    const b = await explicit.prepare({
      uniforms: { frame: { pages, slot: secondSlot, values: secondValues } },
    });
    assert.equal(a.records[0], b.records[0]);
    assert.deepEqual(a.bindGroups[0]!.dynamicOffsets, [0]);
    assert.deepEqual(b.bindGroups[0]!.dynamicOffsets, [256]);
    pages.beginFrame();
    a.writeUniforms();
    b.writeUniforms();
    pages.flush();
    pages.endFrame(true);
    const upload = f.backend.writes.at(-1)!.bytes;
    assert.deepEqual(upload.subarray(0, 80), packer.pack(firstValues));
    assert.deepEqual(upload.subarray(256, 336), packer.pack(secondValues));
    implicit.release(a);
    explicit.release(b);
    implicit.destroy();
    explicit.destroy();
    pages.release(firstSlot);
    pages.release(secondSlot);
    pages.destroy();
  });

  /** A summary alone cannot replace the complete local Schema;native binding acquisition must not run for an unassociated uniform. */
  it('rejects uniform summaries without a concrete local Packer', async () => {
    const f = await inputs('uniform');
    const reference = await createUniformLayoutReference(f.packer);
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, {
        groups: [
          { layout: f.active, bindings: [{ binding: 0, name: 'frame', uniformLayoutReference: reference }] },
          ...f.groups.slice(1),
        ],
      }),
      /concrete UniformPacker/
    );
    assert.equal(f.backend.creates, 0);
  });

  /** Original storage separation rejects CPU uniform references/Packers without reading nested getter-backed summaries. */
  it('rejects uniform references and Packers on storage semantics without executing metadata', async () => {
    const f = await inputs('storage');
    let reads = 0;
    const reference = {
      schemaVersion: 1,
      addressSpace: 'uniform',
      alignment: 16,
      get blockSize() {
        reads++;
        return 16;
      },
      layoutId: 'a'.repeat(64),
    };
    for (const extra of [{ uniformLayoutReference: reference }, { packer: f.packer }]) {
      await assert.rejects(
        DrawBindingCompiler.create(f.backend, {
          groups: [
            ...f.groups.slice(0, 3),
            { layout: f.active, bindings: [{ binding: 0, name: 'storage', ...extra }] },
          ],
        }),
        /Only uniform bindings/
      );
    }
    assert.equal(reads, 0);
    assert.equal(f.backend.creates, 0);
  });

  /** Original kind/type contradictions cannot enter through duplicated private Manifest fields;the actual new unknown semantic boundary rejects them. */
  it('rejects legacy kind layout and extra fields at semantic binding admission', async () => {
    const f = await inputs('uniform');
    for (const extra of [
      { kind: 'uniform-buffer' },
      { kind: 'storage-buffer' },
      { layout: { type: 'storage' } },
      { extra: 1 },
    ]) {
      await assert.rejects(
        DrawBindingCompiler.create(f.backend, {
          groups: [
            { layout: f.active, bindings: [{ binding: 0, name: 'frame', packer: f.packer, ...extra }] },
            ...f.groups.slice(1),
          ],
        }),
        /unsupported field (kind|layout|extra)/
      );
    }
    assert.equal(f.backend.creates, 0);
  });

  /** Original negative/fractional/unsafe minima are rejected at the actual Schema association even when only opaque native factories are doubled. */
  it('rejects malformed uniform minimum values before native binding creation', async () => {
    const f = await inputs('uniform');
    for (const minBindingSize of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const layout = await f.backend.layouts.getOrCreate({
        entries: [{ binding: 0, visibility: 1, buffer: { type: 'uniform', minBindingSize } }],
      });
      await assert.rejects(
        DrawBindingCompiler.create(f.backend, {
          groups: [
            { layout, bindings: [{ binding: 0, name: 'frame', packer: f.packer }] },
            ...f.groups.slice(1),
          ],
        }),
        /minBindingSize.*blockSize/
      );
    }
    assert.equal(f.backend.creates, 0);
  });

  it('validates storage dynamic-offset alignment and effective range at preparation', async () => {
    const f = await inputs('storage');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    await assert.rejects(
      compiler.prepare({ resources: { records: { resource: f.storage, dynamicOffset: 4 } } }),
      /aligned/
    );
    const draw = await compiler.prepare({
      resources: { records: { resource: f.storage, dynamicOffset: 0 } },
    });
    assert.deepEqual(draw.bindGroups[3]!.dynamicOffsets, [0]);
    compiler.release(draw);
    await assert.rejects(
      compiler.prepare({
        resources: { records: { resource: f.storage, dynamicOffset: 256, staticSize: 16 } },
      }),
      /exceed/
    );
    compiler.destroy();
  });

  it('rejects a non-active layout generation before resource creation', async () => {
    const f = await inputs();
    const other = await inputs();
    f.groups[2]!.layout = other.active;
    await assert.rejects(
      DrawBindingCompiler.create(f.backend, { groups: f.groups }),
      /another device generation or owner/
    );
    assert.equal(f.backend.creates, 0);
  });

  it('rejects a non-active generation before reusing an empty group', async () => {
    const f = await inputs('empty');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const first = await compiler.prepare({});
    compiler.release(first);
    f.backend.deviceGeneration++;
    await assert.rejects(compiler.prepare({}), /device generation/);
    assert.equal(f.backend.creates, 1);
    compiler.destroy();
  });

  it('propagates real uniform upload failure and retains retry through the frame owner', async () => {
    const f = await inputs('uniform');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const slot = f.pages.allocate();
    const draw = await compiler.prepare({
      uniforms: { block: { pages: f.pages, slot, values: { u_value: 1 } } },
    });
    f.pages.beginFrame();
    draw.writeUniforms();
    f.backend.failUpload = true;
    assert.throws(() => f.pages.flush(), /upload rejected/);
    f.pages.endFrame(false);
    f.backend.failUpload = false;
    f.pages.beginFrame();
    draw.writeUniforms();
    f.pages.flush();
    f.pages.endFrame(true);
    assert.equal(f.backend.writes.length, 1);
    assert.equal(new DataView(f.backend.writes[0]!.bytes.buffer).getFloat32(0, true), 1);
    compiler.release(draw);
    compiler.destroy();
    f.pages.release(slot);
  });
});

describe('prepared draw bindings: actual lifetime and stable-frame behavior', () => {
  it('replaces the actual draw group in four native calls without mutating prepared base commands', async () => {
    const f = await inputs('storage');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const other = f.backend.resources.registerBuffer({ size: 64 } as GPUBuffer, 64, 128);
    const first = await compiler.prepare({ resources: { records: { resource: f.storage, staticSize: 16 } } });
    const second = await compiler.prepare({ resources: { records: { resource: other, staticSize: 16 } } });
    const wrapper = new SurfacePassBindings(first);
    const original = first.bindGroups[3];
    const calls: { index: number; group: GPUBindGroup | null | undefined }[] = [];
    const pass = {
      /** Observe only real native set calls;the production binder chooses the groups. */ setBindGroup(
        index: number,
        group: GPUBindGroup | null | undefined
      ): undefined {
        calls.push({ index, group });
        return undefined;
      },
    };
    for (const binding of [first, wrapper]) {
      calls.length = 0;
      binding.setBindGroups(pass, second.bindGroups[3]);
      assert.deepEqual(
        calls.map((call) => call.index),
        [0, 1, 2, 3]
      );
      assert.equal(calls[3]!.group, second.bindGroups[3]!.record.bindGroup);
      assert.equal(first.bindGroups[3], original);
    }
    compiler.release(first);
    compiler.release(second);
    compiler.destroy();
  });
  it('captures every external uniform reference before the first asynchronous association', async () => {
    const f = await inputs('uniform');
    const reference0 = await createUniformLayoutReference(f.packer);
    const reference1 = { ...reference0 };
    const layout = await f.backend.layouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 1,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
        },
        {
          binding: 1,
          visibility: 1,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
        },
      ],
    });
    const groups = [
      {
        layout,
        bindings: [
          { binding: 0, name: 'first', packer: f.packer, uniformLayoutReference: reference0 },
          { binding: 1, name: 'second', packer: f.packer, uniformLayoutReference: reference1 },
        ],
      },
      ...f.groups.slice(1),
    ];
    const preparing = DrawBindingCompiler.create(f.backend, { groups });
    reference1.layoutId = '0'.repeat(64);
    reference1.blockSize = 32;
    const compiler = await preparing;
    assert.equal(compiler.layouts[0], layout);
    compiler.destroy();
  });

  it('writes changing private values and binds without hash/layout/source reinspection', async () => {
    const f = await inputs('uniform');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const slot = f.pages.allocate();
    const values = { u_value: 1 };
    const draw = await compiler.prepare({ uniforms: { block: { pages: f.pages, slot, values } } });
    const commands = draw.bindGroups;
    const get = mock.method(f.backend.bindGroups, 'getOrCreate');
    const digest = mock.method(crypto.subtle, 'digest');
    const describe = mock.method(Object, 'getOwnPropertyDescriptors', () => {
      throw new Error('frame metadata scan');
    });
    const stringify = mock.method(JSON, 'stringify', () => {
      throw new Error('frame serialization');
    });
    try {
      for (let frame = 0; frame < 5; frame++) {
        values.u_value = frame + 10;
        f.pages.beginFrame();
        draw.writeUniforms();
        draw.setBindGroups({ setBindGroup() {} });
        f.pages.flush();
        f.pages.endFrame(true);
      }
      assert.equal(draw.bindGroups, commands);
      assert.equal(get.mock.callCount(), 0);
      assert.equal(digest.mock.callCount(), 0);
    } finally {
      describe.mock.restore();
      stringify.mock.restore();
    }
    assert.equal(new DataView(f.backend.writes[4]!.bytes.buffer).getFloat32(0, true), 14);
    compiler.release(draw);
    assert.throws(() => draw.writeUniforms(), /released/);
    assert.throws(() => draw.setBindGroups({ setBindGroup() {} }), /released/);
    compiler.destroy();
    f.pages.release(slot);
  });

  it('unwinds partial leases on native preparation failure', async () => {
    const f = await inputs('uniform');
    const textureLayout = await f.backend.layouts.getOrCreate({
      entries: [{ binding: 0, visibility: 2, texture: {} }],
    });
    const groups = [
      f.groups[0]!,
      f.groups[1]!,
      { layout: textureLayout, bindings: [{ binding: 0, name: 'color' }] },
      f.groups[3]!,
    ];
    const compiler = await DrawBindingCompiler.create(f.backend, { groups });
    const slot = f.pages.allocate();
    const key = await f.backend.bindGroups.prepareKey({
      layout: f.active,
      bindings: [{ binding: 0, resource: f.backend.resources.get(slot.buffer), staticSize: 16 }],
    });
    mock.method(f.backend, 'createBindGroup', (descriptor: GPUBindGroupDescriptor) => {
      if (descriptor.layout === textureLayout.layout) {
        throw new Error('native rejected');
      }
      return {} as GPUBindGroup;
    });
    await assert.rejects(
      compiler.prepare({
        uniforms: { block: { pages: f.pages, slot, values: { u_value: 1 } } },
        ...textureRequest(f),
      }),
      /native rejected/
    );
    assert.equal(f.backend.bindGroups.getStats().size, 2);
    assert.equal(f.backend.bindGroups.getReferenceCount(key), 0);
    compiler.destroy();
    assert.equal(f.backend.bindGroups.getStats().evictableCount, 2);
    f.pages.release(slot);
  });

  it('releases an empty lease if the compiler retires during native acquisition', async () => {
    const f = await inputs('empty');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    let finish!: (group: GPUBindGroup) => void;
    let entered!: () => void;
    const native = new Promise<GPUBindGroup>((resolve) => {
      finish = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    mock.method(f.backend, 'createBindGroup', () => {
      entered();
      return native;
    });
    const preparing = compiler.prepare({});
    await started;
    compiler.destroy();
    finish({} as GPUBindGroup);
    await assert.rejects(preparing, /destroyed/);
    const key = await f.backend.bindGroups.prepareKey({ layout: f.empty, bindings: [] });
    assert.equal(f.backend.bindGroups.getReferenceCount(key), 0);
    assert.equal(f.backend.bindGroups.getStats().nativeInFlightCount, 0);
  });

  it('cannot publish an earlier group retired while a later group awaits native work', async () => {
    const f = await inputs('uniform');
    const textureLayout = await f.backend.layouts.getOrCreate({
      entries: [{ binding: 0, visibility: 2, texture: {} }],
    });
    const groups = [
      f.groups[0]!,
      f.groups[1]!,
      { layout: textureLayout, bindings: [{ binding: 0, name: 'color' }] },
      f.groups[3]!,
    ];
    const compiler = await DrawBindingCompiler.create(f.backend, { groups });
    const slot = f.pages.allocate();
    let finish!: (group: GPUBindGroup) => void;
    let entered!: () => void;
    const native = new Promise<GPUBindGroup>((resolve) => {
      finish = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    mock.method(f.backend, 'createBindGroup', (descriptor: GPUBindGroupDescriptor) => {
      if (descriptor.layout !== textureLayout.layout) {
        return {} as GPUBindGroup;
      }
      entered();
      return native;
    });
    const preparing = compiler.prepare({
      uniforms: { block: { pages: f.pages, slot, values: { u_value: 1 } } },
      ...textureRequest(f),
    });
    await started;
    f.pages.release(slot);
    finish({} as GPUBindGroup);
    await assert.rejects(preparing, /retired/);
    compiler.destroy();
    assert.equal(f.backend.bindGroups.getStats().evictableCount, 2);
  });

  it('keeps caller-owned slot retirement and encoded-value overwrite protection', async () => {
    const f = await inputs('uniform');
    const compiler = await DrawBindingCompiler.create(f.backend, { groups: f.groups });
    const slot = f.pages.allocate();
    const values = { u_value: 1 };
    const draw = await compiler.prepare({ uniforms: { block: { pages: f.pages, slot, values } } });
    f.pages.beginFrame();
    draw.writeUniforms();
    values.u_value = 2;
    assert.throws(() => draw.writeUniforms(), /separate value snapshot/);
    f.pages.flush();
    compiler.release(draw);
    assert.equal(f.pages.slotCount, 1);
    f.pages.release(slot);
    f.pages.endFrame(true);
    assert.equal(f.pages.slotCount, 0);
    compiler.destroy();
  });
});
