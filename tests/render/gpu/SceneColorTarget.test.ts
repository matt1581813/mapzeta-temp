import assert from 'node:assert/strict';
import test from 'node:test';
import { SceneColorTarget } from '../../../src/render/gpu/SceneColorTarget.js';
import type {
  SceneColorOwner,
  SceneColorOptions,
  SceneColorFormat,
} from '../../../src/render/gpu/SceneColorTarget.js';

/** Only native allocation/view/retirement are replaced; the real target owns candidates, publication and failure rollback. */
class Owner implements SceneColorOwner {
  deviceGeneration = 1;
  destroyed = false;
  readonly device = { limits: { maxTextureDimension2D: 4096 } };
  readonly allocations: { texture: GPUTexture; descriptor: GPUTextureDescriptor }[] = [];
  readonly released: GPUTexture[] = [];
  failView = false;
  failAllocate = false;
  /** Native creation seam, without implementing any target policy. */
  createTextureResource(descriptor: GPUTextureDescriptor): GPUTexture {
    if (this.failAllocate) {
      throw new Error('Allocation failure');
    }
    const texture = { label: descriptor.label } as GPUTexture;
    this.allocations.push({ texture, descriptor });
    return texture;
  }
  /** Native view failure occurs after actual parent ownership has been acquired. */
  createTextureView(texture: GPUTexture): GPUTextureView {
    if (this.failView) {
      throw new Error('View failure');
    }
    return { label: texture.label } as GPUTextureView;
  }
  /** Record only native retirement; target logic decides exactly when it occurs. */
  releaseTextureResource(texture: GPUTexture): void {
    this.released.push(texture);
  }
}
/** Adapt original atomic update to real prepare/publish methods, without reproducing allocation or publication logic. */
function _update(target: SceneColorTarget, options: SceneColorOptions) {
  const candidate = target.prepare(options);
  target.publish(candidate);
  return candidate;
}

/** Original: UNORM and linear storage have different identities, exact byte costs and format admission before allocation. */
test('isolates unlit UNORM and rejects unsupported formats before allocation', () => {
  const owner = new Owner();
  const target = new SceneColorTarget(owner);
  const linear = _update(target, { width: 2, height: 3 });
  const unlit = _update(target, { width: 2, height: 3, format: 'bgra8unorm' });
  assert.notEqual(unlit, linear);
  assert.equal(_update(target, { width: 2, height: 3, format: 'bgra8unorm' }), unlit);
  assert.equal(unlit.byteLength, 24);
  assert.throws(
    () => target.prepare({ width: 2, height: 3, format: 'rgba8unorm-srgb' as SceneColorFormat }),
    TypeError
  );
  assert.equal(owner.allocations.length, 2);
  target.destroy();
  assert.equal(owner.released.length, 2);
});
/** Original: explicit FP32 HDR is 16 bytes/pixel and unchanged preparation reuses its exact snapshot/view. */
test('accounts for FP32 HDR storage and reuses exact identity', () => {
  const owner = new Owner();
  const target = new SceneColorTarget(owner);
  const hdr = _update(target, { width: 2, height: 3, format: 'rgba32float' });
  assert.equal(hdr.byteLength, 96);
  assert.equal(_update(target, { width: 2, height: 3, format: 'rgba32float' }), hdr);
  assert.equal(owner.allocations.length, 1);
  target.destroy();
  assert.equal(owner.released.length, 1);
});
/** Original: invalid extents/samples fail at the resource creation boundary without native work. */
test('rejects invalid extents and sample counts before allocation', () => {
  const owner = new Owner();
  const target = new SceneColorTarget(owner);
  for (const width of [0, -1, 0.5, NaN, Infinity, 4097]) {
    assert.throws(() => target.prepare({ width, height: 2 }), RangeError);
  }
  assert.throws(() => target.prepare({ width: 2, height: 2, sampleCount: 4 }), RangeError);
  assert.equal(owner.allocations.length, 0);
});
/** Original: default FP16 target and all prepared descriptors retain immutable identity. */
test('reuses unchanged targets and publishes immutable identity', () => {
  const owner = new Owner();
  const target = new SceneColorTarget(owner);
  const first = _update(target, { width: 2, height: 3 });
  assert.equal(_update(target, { width: 2, height: 3 }), first);
  for (const value of [first, first.renderPass, first.renderPass.colorAttachments]) {
    assert.ok(Object.isFrozen(value));
  }
  assert.equal(first.format, 'rgba16float');
  assert.equal(first.byteLength, 48);
  assert.equal(owner.allocations.length, 1);
});
/** Original: replacement view failure releases its new parent and preserves the old usable target. */
test('keeps old color usable when replacement view creation fails', () => {
  const owner = new Owner();
  const target = new SceneColorTarget(owner);
  const old = _update(target, { width: 2, height: 2 });
  owner.failView = true;
  assert.throws(() => target.prepare({ width: 4, height: 4 }), /View failure/);
  assert.equal(target.snapshot, old);
  assert.equal(target.prepared, undefined);
  assert.deepEqual(owner.released, [owner.allocations[1]!.texture]);
});
/** Original: the former owned parent retires only after complete replacement publication. */
test('retires previous owned color only after replacement succeeds', () => {
  const owner = new Owner();
  const target = new SceneColorTarget(owner);
  const old = _update(target, { width: 2, height: 2 });
  const next = target.prepare({ width: 4, height: 4 });
  assert.equal(target.snapshot, old);
  assert.equal(target.prepared, next);
  assert.deepEqual(owner.released, []);
  target.publish(next);
  assert.equal(target.snapshot, next);
  assert.deepEqual(owner.released, [old.texture]);
});
/** Original: a stale native device generation cannot allocate another target. */
test('rejects changed device generation without allocation', () => {
  const owner = new Owner();
  const target = new SceneColorTarget(owner);
  owner.deviceGeneration++;
  assert.throws(() => target.prepare({ width: 2, height: 2 }), /stale/);
  assert.equal(owner.allocations.length, 0);
});
/** Original: destroy releases only the color once and prevents later allocation. */
test('destroys its owned color exactly once', () => {
  const owner = new Owner();
  const target = new SceneColorTarget(owner);
  _update(target, { width: 2, height: 2 });
  target.destroy();
  target.destroy();
  assert.equal(owner.released.length, 1);
  assert.equal(target.snapshot, undefined);
  assert.throws(() => target.prepare({ width: 2, height: 2 }), /destroyed/);
});
/** Supplemental: obsolete preparation cannot publish; returning to current extent cancels only the candidate. */
test('preserves published color when cancelling an obsolete candidate', () => {
  const owner = new Owner();
  const target = new SceneColorTarget(owner);
  const current = _update(target, { width: 2, height: 2 });
  const candidate = target.prepare({ width: 3, height: 3 });
  assert.equal(target.prepare({ width: 3, height: 3 }), candidate);
  assert.equal(target.prepare({ width: 2, height: 2 }), current);
  assert.equal(target.prepared, undefined);
  assert.deepEqual(owner.released, [candidate.texture]);
  assert.throws(() => target.publish(candidate), /token/);
  assert.equal(target.publish(current), false);
  target.destroy();
  assert.deepEqual(owner.released, [candidate.texture, current.texture]);
});
/** Supplemental: a failed new allocation preserves both the actual current and its existing complete candidate. */
test('keeps existing publication and candidate on later allocation failure', () => {
  const owner = new Owner();
  const target = new SceneColorTarget(owner);
  const current = _update(target, { width: 2, height: 2 });
  const candidate = target.prepare({ width: 3, height: 3 });
  owner.failAllocate = true;
  assert.throws(() => target.prepare({ width: 4, height: 4 }), /Allocation failure/);
  assert.equal(target.snapshot, current);
  assert.equal(target.prepared, candidate);
  assert.deepEqual(owner.released, []);
  target.destroy();
  assert.equal(owner.released.length, 2);
});
