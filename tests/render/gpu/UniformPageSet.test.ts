import assert from 'node:assert/strict';
import test from 'node:test';
import { UniformPageSet } from '../../../src/render/gpu/UniformPageSet.js';
import type { UniformPageOwner } from '../../../src/render/gpu/UniformPageSet.js';
import { UniformValueHistory } from '../../../src/render/gpu/UniformValueHistory.js';

/** Only native buffer/group/upload effects are doubled; all allocation/transaction algorithms are production. */
class Owner implements UniformPageOwner {
  deviceGeneration = 1;
  destroyed = false;
  readonly buffers = new Set<GPUBuffer>();
  readonly writes: { buffer: GPUBuffer; offset: number; bytes: Uint8Array }[] = [];
  groupCount = 0;
  releases = 0;
  uploadAttempts = 0;
  failUploadAt = -1;
  failGroup = false;
  readonly device = {
    limits: {
      minUniformBufferOffsetAlignment: 256,
      maxUniformBufferBindingSize: 65536,
      maxBufferSize: 1048576,
    },
    queue: {
      /** Native queue.writeBuffer copies input before returning. */ writeBuffer: (
        buffer: GPUBuffer,
        offset: number,
        data: Uint8Array<ArrayBuffer>,
        dataOffset: number,
        size: number
      ): void => {
        this.uploadAttempts++;
        if (this.uploadAttempts === this.failUploadAt) {
          throw new Error('injected upload failure');
        }
        this.writes.push({ buffer, offset, bytes: data.slice(dataOffset, dataOffset + size) });
      },
    },
  };
  /** Stand in for a native GPUBuffer allocation, retaining only native identity. */
  createUniformBuffer(size: number, label: string): GPUBuffer {
    const buffer = { size, label } as GPUBuffer;
    this.buffers.add(buffer);
    return buffer;
  }
  /** Track native release, without implementing page recycling in this boundary double. */
  releaseUniformBuffer(buffer: GPUBuffer): void {
    assert.equal(this.buffers.delete(buffer), true);
    this.releases++;
  }
  /** Return a native-group identity; descriptor correctness also runs on actual GPU in the hardware gate. */
  createUniformBindGroup(
    _layout: GPUBindGroupLayout,
    buffer: GPUBuffer,
    _binding: number,
    _size: number,
    label: string
  ): GPUBindGroup {
    if (this.failGroup) {
      throw new Error('injected binding failure');
    }
    this.groupCount++;
    return { buffer, label } as unknown as GPUBindGroup;
  }
}

/** Original two-slot-per-page fixture with one authoritative owner, replacing the dual system/backend API. */
function fixture() {
  const owner = new Owner();
  const options = {
    owner,
    layout: {} as GPUBindGroupLayout,
    blockSize: 16,
    label: 'spec.pages',
    pageSlots: 2,
  };
  return { owner, options, pages: new UniformPageSet(options) };
}

/** Sparse surface pages must preserve the unchanged middle slot when combining the dirty endpoints. */
test('uploads one bounded span and preserves clean CPU-mirrored slot bytes', () => {
  const owner = new Owner();
  const pages = new UniformPageSet({
    owner,
    blockSize: 16,
    pageSlots: 3,
    label: 'surface.span',
    ...{ uploadMode: 'span' as const },
  });
  const slots = [pages.allocate(), pages.allocate(), pages.allocate()];
  pages.beginFrame();
  for (let index = 0; index < slots.length; index++) {
    pages.write(slots[index]!, new Uint8Array(16).fill((index + 1) * 10));
  }
  pages.flush();
  pages.endFrame(true);
  pages.beginFrame();
  pages.write(slots[0]!, new Uint8Array(16).fill(11));
  pages.write(slots[2]!, new Uint8Array(16).fill(31));
  for (const slot of slots) {
    pages.markUsed(slot);
  }
  assert.deepEqual(pages.flush(), { calls: 1, bytes: 528 });
  const upload = owner.writes.at(-1)!;
  assert.equal(upload.offset, 0);
  assert.deepEqual(upload.bytes.subarray(0, 16), new Uint8Array(16).fill(11));
  assert.deepEqual(upload.bytes.subarray(256, 272), new Uint8Array(16).fill(20));
  assert.deepEqual(upload.bytes.subarray(512, 528), new Uint8Array(16).fill(31));
  assert.equal(upload.bytes[255], 0);
  assert.deepEqual(pages.flush(), { calls: 0, bytes: 0 });
  pages.endFrame(true);
  pages.destroy();
  assert.equal(owner.buffers.size, 0);
});

/** Aborting a submitted-to-queue upload still requires one complete retry before accepting a Scene encoder. */
test('reuploads the sparse span after discard and after an actual native upload failure', () => {
  const owner = new Owner();
  const pages = new UniformPageSet({
    owner,
    blockSize: 16,
    pageSlots: 3,
    label: 'surface.retry',
    ...{ uploadMode: 'span' as const },
  });
  const slots = [pages.allocate(), pages.allocate(), pages.allocate()];
  pages.beginFrame();
  for (let index = 0; index < slots.length; index++) {
    pages.write(slots[index]!, new Uint8Array(16).fill((index + 1) * 10));
  }
  pages.flush();
  pages.endFrame(true);
  pages.beginFrame();
  pages.write(slots[0]!, new Uint8Array(16).fill(12));
  pages.write(slots[2]!, new Uint8Array(16).fill(32));
  assert.equal(pages.flush().calls, 1);
  pages.endFrame(false);
  pages.beginFrame();
  assert.equal(pages.write(slots[0]!, new Uint8Array(16).fill(12)), false);
  assert.equal(pages.flush().calls, 1);
  pages.endFrame(true);
  pages.beginFrame();
  pages.write(slots[0]!, new Uint8Array(16).fill(13));
  pages.write(slots[2]!, new Uint8Array(16).fill(33));
  owner.failUploadAt = owner.uploadAttempts + 1;
  assert.throws(() => pages.flush(), /injected upload failure/);
  pages.endFrame(false);
  pages.beginFrame();
  assert.deepEqual(pages.flush(), { calls: 1, bytes: 528 });
  const upload = owner.writes.at(-1)!;
  assert.equal(upload.bytes[0], 13);
  assert.equal(upload.bytes[256], 20);
  assert.equal(upload.bytes[512], 33);
  pages.endFrame(true);
  pages.destroy();
  assert.equal(owner.buffers.size, 0);
});

/** A flush with already uploaded dirty entries must start/end at the remaining changed records. */
test('bounds a span by pending revisions and keeps encoded-value overwrite protection', () => {
  const owner = new Owner();
  const pages = new UniformPageSet({
    owner,
    blockSize: 16,
    pageSlots: 3,
    label: 'surface.revisions',
    ...{ uploadMode: 'span' as const },
  });
  const slots = [pages.allocate(), pages.allocate(), pages.allocate()];
  pages.beginFrame();
  for (const slot of slots) {
    pages.write(slot, new Uint8Array(16).fill(1));
  }
  pages.flush();
  pages.endFrame(true);
  pages.beginFrame();
  pages.write(slots[0]!, new Uint8Array(16).fill(2));
  pages.write(slots[2]!, new Uint8Array(16).fill(3));
  assert.equal(pages.flush().calls, 1);
  pages.write(slots[1]!, new Uint8Array(16).fill(4));
  assert.deepEqual(pages.flush(), { calls: 1, bytes: 16 });
  assert.equal(owner.writes.at(-1)!.offset, 256);
  pages.markUsed(slots[1]!);
  assert.throws(() => pages.write(slots[1]!, new Uint8Array(16).fill(5)), /separate value snapshot/);
  pages.endFrame(true);
  pages.destroy();
});

/** The internal optional strategy is admitted at construction rather than silently normalized per frame. */
test('rejects an unknown upload mode at page creation', () => {
  const owner = new Owner();
  assert.throws(
    () =>
      new UniformPageSet({ owner, blockSize: 16, label: 'invalid.mode', ...{ uploadMode: 'spna' as never } }),
    /upload mode/
  );
  assert.equal(owner.buffers.size, 0);
});

/** Original fixed-storage admission and no repeated slot lookup. */
test('binds bytes once and freezes encoded values without another slot lookup', (context) => {
  const { owner, pages } = fixture();
  const bytes = new Uint8Array(16).fill(3);
  const slot = pages.allocate();
  const writer = pages.prepareWriteAndUse(slot, bytes);
  const probe = pages as unknown as { _getSlot(slot: unknown): unknown };
  const lookup = context.mock.method(probe, '_getSlot');
  pages.beginFrame();
  assert.equal(writer(), true);
  assert.equal(writer(), false);
  bytes[0] = 4;
  assert.throws(writer, /separate value snapshot/);
  pages.flush();
  assert.equal(owner.writes[0]?.bytes[0], 3);
  pages.endFrame(true);
  pages.beginFrame();
  assert.equal(writer(), true);
  pages.flush();
  pages.endFrame(true);
  assert.equal(owner.writes[1]?.bytes[0], 4);
  assert.equal(lookup.mock.callCount(), 0);
  pages.destroy();
});

/** Original prepared writers retain actual lifetime guards after admission. */
test('retains bound-writer slot, transaction and generation lifetime checks', () => {
  const { owner, pages } = fixture();
  const slot = pages.allocate();
  const writer = pages.prepareWriteAndUse(slot, new Uint8Array(16));
  assert.throws(writer, /active frame/);
  pages.beginFrame();
  pages.release(slot);
  assert.throws(writer, /live slot/);
  pages.endFrame(false);
  const next = pages.prepareWriteAndUse(pages.allocate(), new Uint8Array(16));
  pages.beginFrame();
  owner.deviceGeneration = 2;
  assert.throws(next, /stale/);
  owner.deviceGeneration = 1;
  pages.endFrame(false);
  pages.destroy();
  assert.throws(next, /destroyed/);
});

/** Original one-time byte-shape admission and pre-upload abort preservation. */
test('admits the bound byte shape once and preserves canceled uploads', () => {
  const { owner, pages } = fixture();
  const slot = pages.allocate();
  assert.throws(() => pages.prepareWriteAndUse(slot, new Uint8Array(12)), /exactly/);
  const writer = pages.prepareWriteAndUse(slot, new Uint8Array(16).fill(5));
  pages.beginFrame();
  writer();
  pages.endFrame(false);
  pages.beginFrame();
  writer();
  pages.flush();
  pages.endFrame(true);
  assert.equal(owner.writes[0]?.bytes[0], 5);
  pages.destroy();
});

/** Original prepared-use state is admitted once, with lifecycle checks on each uncertified use. */
test('keeps generation and retirement guards on admitted slot state', () => {
  const { owner, pages } = fixture();
  const slot = pages.allocate();
  const use = pages.prepareUse(slot);
  pages.beginFrame();
  assert.throws(() => pages.markPreparedUsed(use), /initialized/);
  pages.write(slot, new Uint8Array(16));
  pages.markPreparedUsed(use);
  owner.deviceGeneration++;
  assert.throws(() => pages.markPreparedUsed(use), /stale/);
  owner.deviceGeneration--;
  pages.retire();
  assert.throws(() => pages.markPreparedUsed(use), /stale/);
  pages.endFrame(false);
  pages.destroy();
});

/** Original combined-material binding path must expose only its existing native buffer identity. */
test('uses the existing buffer identity when material bindings combine other entries', () => {
  const owner = new Owner();
  const pages = new UniformPageSet({ owner, blockSize: 16, label: 'combined' });
  const slot = pages.allocate();
  assert.equal(slot.bindGroup, undefined);
  assert.equal(slot.reference, slot.buffer);
  assert.equal(owner.buffers.has(slot.reference), true);
  assert.equal(owner.groupCount, 0);
  pages.release(slot);
  pages.destroy();
  assert.equal(owner.buffers.size, 0);
});

/** Original settlement does not scan unchanged live slots. */
test('does not scan live slots during unchanged frame settlement', (context) => {
  const { pages } = fixture();
  const slot = pages.allocate();
  pages.beginFrame();
  pages.write(slot, new Uint8Array(16));
  pages.markUsed(slot);
  pages.flush();
  pages.endFrame(true);
  const probe = pages as unknown as { _slots: Map<unknown, unknown> };
  context.mock.method(probe._slots, 'values', () => {
    throw new Error('Unexpected live-slot scan');
  });
  pages.beginFrame();
  pages.markUsed(slot);
  assert.deepEqual(pages.flush(), { calls: 0, bytes: 0 });
  pages.endFrame(true);
  pages.destroy();
});

/** Original alignment, page expansion and adjacent upload byte counts. */
test('retains aligned addresses across expansion and coalesces adjacent dirty slots', () => {
  const { owner, pages } = fixture();
  const slots = [pages.allocate(), pages.allocate(), pages.allocate()];
  assert.deepEqual(
    slots.map((slot) => slot.offset),
    [0, 256, 0]
  );
  assert.equal(slots[0]!.buffer, slots[1]!.buffer);
  assert.notEqual(slots[0]!.buffer, slots[2]!.buffer);
  pages.beginFrame();
  slots.forEach((slot, i) => {
    pages.write(slot, new Uint8Array(16).fill(i + 1));
    pages.markUsed(slot);
  });
  assert.deepEqual(pages.flush(), { calls: 2, bytes: 288 });
  assert.deepEqual(Array.from(owner.writes[0]!.bytes.slice(256)), Array(16).fill(2));
  pages.endFrame(true);
  pages.destroy();
  assert.equal(owner.buffers.size, 0);
});

/** Original unchanged values retain their group/address and cause zero second-frame uploads. */
test('performs no native upload for retained unchanged bytes', () => {
  const { owner, pages } = fixture();
  const slot = pages.allocate();
  const bytes = new Uint8Array(16).fill(7);
  pages.beginFrame();
  assert.equal(pages.write(slot, bytes), true);
  pages.markUsed(slot);
  pages.flush();
  pages.endFrame(true);
  pages.beginFrame();
  assert.equal(pages.write(slot, bytes), false);
  pages.markUsed(slot);
  assert.deepEqual(pages.flush(), { calls: 0, bytes: 0 });
  pages.endFrame(true);
  assert.equal(owner.groupCount, 1);
  pages.destroy();
});

/** Original same-frame A/B overwrite rejection and copied staging bytes. */
test('rejects single-address A/B overwrite and retains separate snapshots', () => {
  const { owner, pages } = fixture();
  const a = pages.allocate();
  const b = pages.allocate();
  const bytes = new Uint8Array(16).fill(1);
  pages.beginFrame();
  pages.write(a, bytes);
  pages.markUsed(a);
  bytes.fill(2);
  assert.throws(() => pages.write(a, bytes), /separate value snapshot/);
  pages.write(b, bytes);
  pages.markUsed(b);
  bytes.fill(99);
  pages.flush();
  assert.equal(owner.writes[0]!.bytes[0], 1);
  assert.equal(owner.writes[0]!.bytes[256], 2);
  pages.endFrame(true);
  pages.destroy();
});

/** Original logical retirement precedes physical address reuse at submit/discard settlement. */
test('does not recycle a released address until its encoder is settled', () => {
  const { owner, pages } = fixture();
  const a = pages.allocate();
  const b = pages.allocate();
  pages.beginFrame();
  pages.write(a, new Uint8Array(16));
  pages.markUsed(a);
  pages.release(a);
  const c = pages.allocate();
  assert.notEqual(c.buffer, a.buffer);
  assert.throws(() => pages.markUsed(a), /retired/);
  pages.flush();
  pages.endFrame(true);
  const d = pages.allocate();
  assert.notEqual(d, a);
  [b, c, d].forEach((slot) => pages.release(slot));
  assert.equal(owner.buffers.size, 0);
  pages.destroy();
});

/** Original partial native failure conservatively reuploads both pages after abort. */
test('reuploads after partial native upload failure and abort', () => {
  const { owner, pages } = fixture();
  const slots = [pages.allocate(), pages.allocate(), pages.allocate()];
  pages.beginFrame();
  slots.forEach((slot) => {
    pages.write(slot, new Uint8Array(16).fill(3));
    pages.markUsed(slot);
  });
  owner.failUploadAt = 2;
  assert.throws(() => pages.flush(), /injected upload failure/);
  pages.endFrame(false);
  pages.beginFrame();
  slots.forEach((slot) => pages.markUsed(slot));
  owner.failUploadAt = -1;
  assert.deepEqual(pages.flush(), { calls: 2, bytes: 288 });
  pages.endFrame(true);
  pages.destroy();
});

/** Original dirty values survive an abort before any native upload. */
test('preserves pending changes across a pre-upload abort', () => {
  const { pages } = fixture();
  const slot = pages.allocate();
  const bytes = new Uint8Array(16).fill(4);
  pages.beginFrame();
  pages.write(slot, bytes);
  pages.markUsed(slot);
  pages.endFrame(false);
  pages.beginFrame();
  assert.equal(pages.write(slot, bytes), false);
  pages.markUsed(slot);
  assert.equal(pages.flush().calls, 1);
  pages.endFrame(true);
  pages.destroy();
});

/** Original unencoded value can change after an earlier flush if it is flushed again before submission. */
test('allows another flush after modifying an unencoded slot', () => {
  const { owner, pages } = fixture();
  const slot = pages.allocate();
  pages.beginFrame();
  pages.write(slot, new Uint8Array(16));
  pages.flush();
  pages.write(slot, new Uint8Array(16).fill(8));
  pages.markUsed(slot);
  assert.equal(pages.flush().calls, 1);
  assert.equal(owner.writes[1]!.bytes[0], 8);
  pages.endFrame(true);
  pages.destroy();
});

/** Original partial allocation failure must retire the buffer that no binding can reference. */
test('unwinds native buffer ownership after bind-group creation failure', () => {
  const { owner, pages } = fixture();
  owner.failGroup = true;
  assert.throws(() => pages.allocate(), /injected binding failure/);
  assert.equal(owner.buffers.size, 0);
  pages.destroy();
});

/** Original device generation and foreign address failures remain independent of equal numeric generations. */
test("rejects stale generations and another owner's native addresses", () => {
  const first = fixture();
  const other = fixture();
  const slot = other.pages.allocate();
  first.pages.beginFrame();
  assert.throws(() => first.pages.write(slot, new Uint8Array(16)), /another owner/);
  first.owner.deviceGeneration++;
  assert.throws(() => first.pages.allocate(), /stale/);
  first.pages.endFrame(false);
  first.pages.destroy();
  other.pages.destroy();
});

/** Original constructor/preparation size gates are kept outside the admitted bound writer. */
test('rejects invalid limits and wrong blocks before native upload', () => {
  const { owner, options, pages } = fixture();
  assert.throws(() => new UniformPageSet({ ...options, blockSize: 3 }), RangeError);
  assert.throws(() => new UniformPageSet({ ...options, blockSize: 65540 }), RangeError);
  const slot = pages.allocate();
  pages.beginFrame();
  assert.throws(() => pages.write(slot, new Uint8Array(4)), RangeError);
  assert.throws(() => pages.markUsed(slot), /initialized/);
  assert.equal(owner.writes.length, 0);
  pages.endFrame(false);
  pages.destroy();
});

/** Original overlapping-frame rejection and idempotent teardown after settlement. */
test('rejects overlapping frames and destroys idempotently after settlement', () => {
  const { owner, pages } = fixture();
  pages.allocate();
  pages.beginFrame();
  assert.throws(() => pages.beginFrame(), /already active/);
  assert.throws(() => pages.destroy(), /Settle/);
  pages.endFrame(false);
  pages.destroy();
  pages.destroy();
  assert.equal(owner.releases, 1);
  assert.throws(() => pages.allocate(), /destroyed/);
});

/** Original scope specification 4: one owner proof covers all admitted addresses within a synchronous range. */
test('validates a shared page owner once per certified scope', (context) => {
  const { owner, pages } = fixture();
  pages.beginFrame();
  const a = new UniformValueHistory(pages);
  const b = new UniformValueHistory(pages);
  const slotA = a.acquire(new Uint8Array(16).fill(1));
  const slotB = b.acquire(new Uint8Array(16).fill(2));
  a.reuse();
  b.reuse();
  const probe = pages as unknown as { _assertActive(): void; _useScope: unknown };
  const validate = context.mock.method(probe, '_assertActive');
  const mark = context.mock.method(pages, 'markPreparedUsed');
  const scope = { active: true, owner };
  for (let i = 0; i < 100; i++) {
    assert.equal(a.reuse(scope), slotA);
    assert.equal(b.reuse(scope), slotB);
  }
  assert.equal(validate.mock.callCount(), 1);
  assert.equal(mark.mock.callCount(), 1);
  assert.throws(() => pages.write(slotA, new Uint8Array(16).fill(3)), /separate value snapshot/);
  pages.flush();
  pages.endFrame(true);
  assert.throws(() => a.reuse(scope), /active frame/);
  assert.throws(() => a.reuse(scope), /active frame/);
  assert.equal(probe._useScope, undefined);
  pages.beginFrame();
  mark.mock.resetCalls();
  assert.equal(a.reuse(scope), slotA);
  assert.equal(mark.mock.callCount(), 1);
  assert.throws(() => pages.write(slotA, new Uint8Array(16).fill(3)), /separate value snapshot/);
  pages.endFrame(false);
  pages.destroy();
  assert.throws(() => a.reuse(scope), /stale/);
});

/** Original scope specification 5: certification cannot revive a separately retired address. */
test('retains individual slot liveness on the certified fast path', (context) => {
  const { owner, pages } = fixture();
  pages.beginFrame();
  const a = new UniformValueHistory(pages);
  const b = new UniformValueHistory(pages);
  a.acquire(new Uint8Array(16).fill(1));
  const slotB = b.acquire(new Uint8Array(16).fill(2));
  const scope = { active: true, owner };
  const mark = context.mock.method(pages, 'markPreparedUsed');
  a.reuse(scope);
  b.reuse(scope);
  assert.equal(mark.mock.callCount(), 1);
  pages.release(slotB);
  assert.throws(() => b.reuse(scope), /retired/);
  pages.flush();
  pages.endFrame(false);
  a.destroy();
  pages.destroy();
});

/** Original scope specification 6: mutable aliasing invalidates certification even when the scope object is unchanged. */
test('does not admit a changed owner through a previous scope proof', (context) => {
  const { owner, pages } = fixture();
  pages.beginFrame();
  const history = new UniformValueHistory(pages);
  history.acquire(new Uint8Array(16));
  const scope = { active: true, owner };
  history.reuse(scope);
  const validate = context.mock.method(pages as unknown as { _assertActive(): void }, '_assertActive');
  scope.owner = new Owner();
  history.reuse(scope);
  assert.equal(validate.mock.callCount(), 1);
  owner.deviceGeneration++;
  assert.throws(() => history.reuse(scope), /stale/);
  pages.endFrame(false);
  pages.destroy();
});

/** Original scope specification 7 deliberately corrupts the same private lifetime invariants as the legacy test. */
test('retains owner, initialization and transaction guards within a certified scope', () => {
  const { owner, pages } = fixture();
  pages.beginFrame();
  const history = new UniformValueHistory(pages);
  history.acquire(new Uint8Array(16));
  const scope = { active: true, owner };
  history.reuse(scope);
  const use = (history as unknown as { _preparedUse: { initialized: boolean; owner: unknown } })._preparedUse;
  const probe = pages as unknown as { _active: boolean };
  use.initialized = false;
  assert.throws(() => history.reuse(scope), /initialized/);
  use.initialized = true;
  use.owner = {};
  assert.throws(() => history.reuse(scope), /another owner/);
  use.owner = pages;
  probe._active = false;
  assert.throws(() => history.reuse(scope), /active frame/);
  probe._active = true;
  assert.doesNotThrow(() => history.reuse(scope));
  pages.endFrame(false);
  history.destroy();
  pages.destroy();
});

/** Original scope specification 8 revokes both slot-level and whole-page proof lifetimes. */
test('revokes certified use on slot release and page retirement', () => {
  const { owner, pages } = fixture();
  pages.beginFrame();
  const a = new UniformValueHistory(pages);
  const b = new UniformValueHistory(pages);
  const slotA = a.acquire(new Uint8Array(16).fill(1));
  b.acquire(new Uint8Array(16).fill(2));
  const scope = { active: true, owner };
  a.reuse(scope);
  b.reuse(scope);
  pages.release(slotA);
  assert.throws(() => a.reuse(scope), /retired/);
  assert.doesNotThrow(() => b.reuse(scope));
  pages.retire();
  assert.throws(() => b.reuse(scope), /stale/);
  pages.flush();
  pages.endFrame(true);
  pages.destroy();
});

/** Original scope specification 9: recycled physical addresses never inherit the retired logical identity. */
test("revalidates scope changes and rejects a recycled slot's old proof", (context) => {
  const { owner, pages } = fixture();
  pages.beginFrame();
  const history = new UniformValueHistory(pages);
  const first = history.acquire(new Uint8Array(16).fill(1));
  const keeper = pages.allocate();
  pages.write(keeper, new Uint8Array(16));
  const a = { active: true, owner };
  const b = { active: true, owner };
  history.reuse(a);
  const validate = context.mock.method(pages as unknown as { _assertActive(): void }, '_assertActive');
  history.reuse(b);
  history.reuse(b);
  history.reuse(a);
  assert.equal(validate.mock.callCount(), 2);
  pages.release(first);
  pages.endFrame(false);
  pages.beginFrame();
  const replacement = pages.allocate();
  assert.notEqual(replacement, first);
  assert.equal(replacement.buffer, first.buffer);
  assert.equal(replacement.offset, first.offset);
  pages.write(replacement, new Uint8Array(16).fill(2));
  pages.markPreparedUsed(pages.prepareUse(replacement), a);
  assert.throws(() => history.reuse(a), /retired/);
  assert.throws(() => pages.write(replacement, new Uint8Array(16).fill(3)), /separate value snapshot/);
  pages.endFrame(false);
  pages.destroy();
});

/** Original scope specification 10 requires full checks when a proof is revoked, foreign or absent. */
test('restores checks for revoked, foreign and absent scope proofs', (context) => {
  const { owner, pages } = fixture();
  pages.beginFrame();
  const history = new UniformValueHistory(pages);
  history.acquire(new Uint8Array(16));
  const scope = { active: true, owner };
  history.reuse(scope);
  scope.active = false;
  const validate = context.mock.method(pages as unknown as { _assertActive(): void }, '_assertActive');
  history.reuse(scope);
  history.reuse(scope);
  history.reuse({ active: true, owner: new Owner() });
  history.reuse();
  assert.equal(validate.mock.callCount(), 4);
  owner.deviceGeneration++;
  assert.throws(() => history.reuse(scope), /stale/);
  pages.endFrame(false);
  pages.destroy();
});

/** Original scope specification 11 retains both A/B/A values through native upload failure and cancellation. */
test('preserves scoped A/B/A bytes after failed flush and aborted submission', () => {
  const { owner, pages } = fixture();
  const history = new UniformValueHistory(pages);
  const a = new Uint8Array(16).fill(1);
  const b = new Uint8Array(16).fill(2);
  const scope = { active: true, owner };
  pages.beginFrame();
  const first = history.acquire(a);
  history.reuse(scope);
  const second = history.acquire(b);
  history.reuse(scope);
  assert.notEqual(first, second);
  assert.equal(history.acquire(a), first);
  assert.equal(history.reuse(scope), first);
  owner.failUploadAt = 1;
  assert.throws(() => pages.flush(), /injected upload failure/);
  pages.endFrame(false);
  assert.throws(() => history.reuse(scope), /active frame/);
  pages.beginFrame();
  history.reuse(scope);
  owner.failUploadAt = -1;
  assert.equal(pages.flush().calls, 1);
  pages.endFrame(true);
  history.destroy();
  pages.destroy();
});

/** Original scope specification 12 keeps owner proofs local even when two page sets share one device. */
test('keeps certified proofs independent between page sets', (context) => {
  const { owner, pages, options } = fixture();
  const other = new UniformPageSet({ ...options, label: 'other.pages' });
  const scope = { active: true, owner };
  const histories = [pages, other].map((set) => {
    set.beginFrame();
    const history = new UniformValueHistory(set);
    history.acquire(new Uint8Array(16));
    history.reuse();
    return history;
  });
  const checks = [pages, other].map((set) =>
    context.mock.method(set as unknown as { _assertActive(): void }, '_assertActive')
  );
  for (const history of histories) {
    history.reuse(scope);
    history.reuse(scope);
  }
  for (const check of checks) {
    assert.equal(check.mock.callCount(), 1);
  }
  for (const set of [pages, other]) {
    set.endFrame(false);
    set.destroy();
  }
});

/** Original scope specification 13 admits the slot state once instead of looking it up per draw. */
test('reuses admitted history state without Map lookup', (context) => {
  const { pages } = fixture();
  pages.beginFrame();
  const history = new UniformValueHistory(pages);
  const slot = history.acquire(new Uint8Array(16).fill(1));
  history.reuse();
  const lookup = context.mock.method((pages as unknown as { _slots: Map<unknown, unknown> })._slots, 'get');
  for (let i = 0; i < 100; i++) {
    assert.equal(history.reuse(), slot);
  }
  assert.equal(lookup.mock.callCount(), 0);
  assert.throws(() => pages.write(slot, new Uint8Array(16).fill(2)), /separate value snapshot/);
  pages.flush();
  pages.endFrame(true);
  assert.throws(() => history.reuse(), /active frame/);
  pages.beginFrame();
  history.reuse();
  pages.release(slot);
  assert.throws(() => history.reuse(), /retired/);
  pages.endFrame(false);
  pages.destroy();
});

/** Original history specification 18 bounds retained snapshots by concurrent values, not elapsed frames. */
test('bounds value history by simultaneous frame values', () => {
  const { owner, pages } = fixture();
  const history = new UniformValueHistory(pages);
  const bytes = new Uint8Array(16);
  for (let frame = 0; frame < 100; frame++) {
    pages.beginFrame();
    bytes.fill(frame * 2);
    history.acquire(bytes);
    bytes.fill(frame * 2 + 1);
    history.acquire(bytes);
    assert.equal(history.snapshotCount, 2);
    assert.equal(owner.buffers.size, 1);
    pages.flush();
    pages.endFrame(true);
  }
  history.destroy();
  assert.equal(owner.buffers.size, 0);
  pages.destroy();
});

/** Original history specification 19 preserves copied bytes, stable A/B/A identities and exact upload sizes. */
test('keeps history A/B/A values separate and reuses their addresses', () => {
  const { owner, pages } = fixture();
  const history = new UniformValueHistory(pages);
  const a = new Uint8Array(16).fill(1);
  const b = new Uint8Array(16).fill(2);
  pages.beginFrame();
  const first = history.acquire(a);
  a.fill(9);
  const second = history.acquire(b);
  assert.notEqual(second, first);
  assert.equal(history.acquire(new Uint8Array(16).fill(1)), first);
  assert.deepEqual(pages.flush(), { calls: 1, bytes: 272 });
  assert.deepEqual(Array.from(owner.writes[0]!.bytes.subarray(0, 16)), Array(16).fill(1));
  assert.deepEqual(Array.from(owner.writes[0]!.bytes.subarray(256, 272)), Array(16).fill(2));
  pages.endFrame(true);
  pages.beginFrame();
  assert.equal(history.acquire(b), second);
  assert.equal(history.reuse(), second);
  assert.equal(pages.flush().calls, 0);
  assert.equal(history.acquire(a), first);
  assert.equal(pages.flush().calls, 1);
  pages.endFrame(true);
  history.destroy();
  history.destroy();
  assert.equal(owner.buffers.size, 0);
  assert.throws(() => history.acquire(b), /destroyed/);
  pages.destroy();
});

/** Original history specification 20 uses the submission transaction, independent of a scene frame counter. */
test('uses transaction identity after an aborted history update', () => {
  const { pages } = fixture();
  const history = new UniformValueHistory(pages);
  pages.beginFrame();
  const slot = history.acquire(new Uint8Array(16).fill(1));
  pages.flush();
  pages.endFrame(false);
  pages.beginFrame();
  assert.equal(history.acquire(new Uint8Array(16).fill(2)), slot);
  assert.equal(pages.flush().calls, 1);
  pages.endFrame(true);
  history.destroy();
  pages.destroy();
});

/** Original history specification 21 still checks the transaction on an identical-byte match. */
test('does not bypass transaction lifetime for equal history bytes', () => {
  const { pages } = fixture();
  const history = new UniformValueHistory(pages);
  const bytes = new Uint8Array(16).fill(1);
  pages.beginFrame();
  history.acquire(bytes);
  pages.endFrame(false);
  assert.throws(() => history.acquire(bytes), /active frame/);
  assert.throws(() => history.reuse(), /active frame/);
  history.destroy();
  pages.destroy();
});

/** Original history specification 22 rejects wrong-size replacements without altering the previously accepted value. */
test('preserves a history value when a replacement has the wrong byte size', () => {
  const { pages } = fixture();
  const history = new UniformValueHistory(pages);
  const bytes = new Uint8Array(16).fill(1);
  pages.beginFrame();
  const slot = history.acquire(bytes);
  pages.flush();
  pages.endFrame(true);
  pages.beginFrame();
  assert.throws(() => history.acquire(new Uint8Array(12)), RangeError);
  assert.equal(history.acquire(bytes), slot);
  assert.equal(pages.flush().calls, 0);
  pages.endFrame(true);
  history.destroy();
  pages.destroy();
});

/** Original history specification 23 permits logical consumer retirement while the encoder retains its address. */
test('defers history address reclamation until submission settlement', () => {
  const { owner, pages } = fixture();
  const history = new UniformValueHistory(pages);
  pages.beginFrame();
  history.acquire(new Uint8Array(16).fill(7));
  history.destroy();
  assert.equal(owner.buffers.size, 1);
  assert.equal(pages.flush().calls, 1);
  pages.endFrame(true);
  assert.equal(owner.buffers.size, 0);
  pages.destroy();
});
