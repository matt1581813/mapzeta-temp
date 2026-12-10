import assert from 'node:assert/strict';
import test from 'node:test';
import { GBufferManager } from '../../../src/render/gpu/GBufferManager.js';
import type { GBufferOwner } from '../../../src/render/gpu/GBufferManager.js';

/** Only native allocation, view creation and retirement are doubled; the real manager owns publication. */
class Owner implements GBufferOwner {
  deviceGeneration = 1;
  destroyed = false;
  readonly device = {
    limits: { maxColorAttachments: 8, maxColorAttachmentBytesPerSample: 32, maxTextureDimension2D: 4096 },
  };
  readonly created: { texture: GPUTexture; descriptor: GPUTextureDescriptor }[] = [];
  readonly released: GPUTexture[] = [];
  failAt = -1;
  failView = false;
  /** Emulate a native allocation failure without duplicating target algorithms. */
  createTextureResource(descriptor: GPUTextureDescriptor): GPUTexture {
    if (!this.failView && this.created.length === this.failAt) {
      throw new Error('allocation failure');
    }
    const texture = { label: descriptor.label } as GPUTexture;
    this.created.push({ texture, descriptor });
    return texture;
  }
  /** Emulate view failure after the parent texture has been created. */
  createTextureView(texture: GPUTexture): GPUTextureView {
    if (this.failView && this.created.length - 1 === this.failAt) {
      throw new Error('view failure');
    }
    return { label: texture.label } as GPUTextureView;
  }
  /** Record native-owner retirement without reimplementing the manager's lifecycle. */
  releaseTextureResource(texture: GPUTexture): void {
    this.released.push(texture);
  }
}

/** Original six-target construction and atomic publication with immutable logical metadata. */
test('prepares five colors plus depth and publishes the entire GBuffer set', () => {
  const owner = new Owner();
  const target = new GBufferManager(owner);
  const prepared = target.prepare({ width: 16, height: 8 });
  assert.equal(target.snapshot, undefined);
  assert.equal(prepared.textures.length, 6);
  assert.equal(prepared.attachments.colors.length, 5);
  assert.equal(prepared.textures[4]!.format, 'rg16float');
  assert.equal(prepared.textures[5]!.format, 'depth32float');
  assert.equal(prepared.layout.bytesPerSample, 32);
  assert.equal(prepared.byteLength, 16 * 8 * 28);
  assert.equal(prepared.resources[0]!.importedBinding.resourceId, prepared.textures[0]!.id);
  assert.equal('view' in prepared.resources[0]!.importedBinding, false);
  assert.equal('texture' in prepared.resources[0]!.importedBinding, false);
  assert.equal(target.publish(prepared), true);
  assert.equal(target.snapshot, prepared);
  assert.equal(target.publish(prepared), false);
  target.destroy();
  assert.equal(owner.released.length, 6);
});

/** Original stable resources are reused; resize does not retire current before publishing a complete replacement. */
test('reuses stable GBuffer sets and keeps current alive until resize publication', () => {
  const owner = new Owner();
  const target = new GBufferManager(owner);
  const current = target.prepare({ width: 8, height: 8 });
  target.publish(current);
  assert.equal(target.prepare({ width: 8, height: 8 }), current);
  assert.equal(owner.created.length, 6);
  const next = target.prepare({ width: 16, height: 8 });
  assert.equal(target.prepare({ width: 16, height: 8 }), next);
  assert.equal(target.snapshot, current);
  assert.equal(owner.released.length, 0);
  target.publish(next);
  assert.equal(owner.released.length, 6);
  target.destroy();
  assert.equal(owner.released.length, 12);
});

/** Original allocation/view failure rolls back every new parent, including a parent whose view failed. */
test('rolls back partial GBuffer allocation or view failure without losing current', () => {
  for (const view of [false, true]) {
    const owner = new Owner();
    const target = new GBufferManager(owner);
    const current = target.prepare({ width: 8, height: 8 });
    target.publish(current);
    owner.failAt = 8;
    owner.failView = view;
    assert.throws(() => target.prepare({ width: 16, height: 8 }), /failure/);
    assert.equal(target.snapshot, current);
    assert.equal(target.prepared, undefined);
    assert.equal(owner.released.length, view ? 3 : 2);
    target.destroy();
  }
});

/** Original obsolete candidate tokens cannot be republished after a cancellation or another prepare. */
test('cancels obsolete GBuffer tokens and rejects stale publication', () => {
  const owner = new Owner();
  const target = new GBufferManager(owner);
  const current = target.prepare({ width: 8, height: 8 });
  target.publish(current);
  const stale = target.prepare({ width: 16, height: 8 });
  assert.equal(target.prepare({ width: 8, height: 8 }), current);
  assert.equal(owner.released.length, 6);
  assert.throws(() => target.publish(stale), /token/);
  target.destroy();
  target.destroy();
  assert.equal(owner.released.length, 12);
  assert.throws(() => target.prepare({ width: 8, height: 8 }), /alive/);
});

/** Original size and device lifetime admission happens on allocation, not per draw. */
test('checks GBuffer dimensions and device lifetime at allocation boundaries', () => {
  const owner = new Owner();
  const target = new GBufferManager(owner);
  assert.throws(() => target.prepare({ width: 0, height: 8 }), /dimensions/);
  owner.deviceGeneration = 2;
  assert.throws(() => target.prepare({ width: 8, height: 8 }), /alive/);
  assert.equal(owner.created.length, 0);
  target.destroy();
});
