import assert from 'node:assert/strict';
import { it, mock } from 'node:test';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { QuadtreeTile, TileSelection } from '../../../src/render/features/globe/QuadtreeTile.js';
import { TileLoadDemand } from '../../../src/render/features/globe/TileLoadDemand.js';
import type { LoadDemandLists } from '../../../src/render/features/globe/TileLoadDemand.js';

/** Resource-owner seam only; the actual product reconciler and tile identities are tested. */
class Content {
  released = 0;
  freeResources(): void {
    this.released++;
  }
}
/** Original five queue inputs and two geographic roots, without any substitute traversal algorithm. */
function fixture() {
  const roots = QuadtreeTile.createLevelZeroTiles<Content>(new GeographicTilingScheme());
  const lists: LoadDemandLists<Content> = { rendered: [], high: [], medium: [], low: [], heightRequired: [] };
  const cancel = mock.fn<(tile: QuadtreeTile<Content>, reason: string) => void>();
  return { root: roots[0]!, otherRoot: roots[1]!, lists, cancel, demand: new TileLoadDemand(lists, cancel) };
}

it('preserves original membership with no Set mutation on unchanged demand', () => {
  const f = fixture();
  const west = f.root.northwestChild;
  const east = f.root.northeastChild;
  f.lists.rendered.push(west, east);
  f.lists.high.push(west);
  f.lists.heightRequired.push(f.root);
  f.demand.update();
  const members = f.demand.members;
  const add = mock.method(members, 'add');
  const remove = mock.method(members, 'delete');
  const clear = mock.method(members, 'clear');
  for (let frame = 0; frame < 100; frame++) {
    f.demand.update();
  }
  assert.equal(f.demand.members, members);
  assert.equal(members.size, 3);
  assert.equal(add.mock.callCount(), 0);
  assert.equal(remove.mock.callCount(), 0);
  assert.equal(clear.mock.callCount(), 0);
  assert.equal(f.cancel.mock.callCount(), 0);
  f.demand.destroy();
  assert.equal(members.size, 0);
});
it('changes only entering and departing members and retains shared ancestors', () => {
  const f = fixture();
  const west = f.root.northwestChild;
  const east = f.root.northeastChild;
  const south = f.root.southwestChild;
  f.lists.rendered.push(west, east);
  f.demand.update();
  const members = f.demand.members;
  const add = mock.method(members, 'add');
  const remove = mock.method(members, 'delete');
  f.lists.rendered.splice(0, 2, east, south);
  f.demand.update();
  assert.equal(f.demand.members, members);
  assert.deepEqual(
    add.mock.calls.map((c) => c.arguments),
    [[south]]
  );
  assert.deepEqual(
    remove.mock.calls.map((c) => c.arguments),
    [[west]]
  );
  assert.equal(f.demand.discardReason(west), 'obsolete-lod');
  assert.equal(f.demand.discardReason(f.root), undefined);
  assert.equal(f.demand.departedTiles, 1);
  f.lists.rendered.push(west);
  f.demand.update();
  assert.equal(f.demand.discardReason(west), undefined);
  f.demand.destroy();
});
it('preserves all five original demand sources and prunes only optional culled preloads', () => {
  const f = fixture();
  const rendered = f.root.northwestChild;
  const high = rendered.northwestChild;
  const medium = rendered.northeastChild;
  const optional = f.root.northeastChild;
  const neededParent = f.root.southwestChild;
  const height = neededParent.northwestChild;
  optional.lastSelection = neededParent.lastSelection = f.otherRoot.lastSelection = TileSelection.CULLED;
  f.lists.rendered.push(rendered);
  f.lists.high.push(high);
  f.lists.medium.push(medium);
  f.lists.low.push(optional, neededParent, f.otherRoot);
  f.lists.heightRequired.push(height);
  f.demand.update();
  for (const tile of [f.root, rendered, high, medium, neededParent, height, f.otherRoot]) {
    assert.equal(f.demand.discardReason(tile), undefined);
  }
  assert.equal(f.demand.discardReason(optional), 'outside-demand-region');
  assert.deepEqual(f.lists.low, [neededParent, f.otherRoot]);
  f.demand.destroy();
});
it('retains culled low-priority sibling preloads when preserveCulledLow is enabled', () => {
  const f = fixture();
  f.demand.preserveCulledLow = true;
  const rendered = f.root.northwestChild;
  const sibling = f.root.northeastChild;
  sibling.lastSelection = TileSelection.CULLED;
  f.lists.rendered.push(rendered);
  f.lists.low.push(sibling);
  f.demand.update();
  assert.equal(f.demand.discardReason(sibling), undefined);
  assert.deepEqual(f.lists.low, [sibling]);
  f.demand.destroy();
});
it('publishes every departure before any cancellation callback can consult demand', () => {
  const f = fixture();
  const west = f.root.northwestChild;
  const east = f.root.northeastChild;
  const observations: (string | undefined)[] = [];
  f.lists.rendered.push(west, east);
  f.demand.update();
  f.cancel.mock.mockImplementation((tile) => {
    if (tile === west) {
      observations.push(f.demand.discardReason(east));
    }
    if (tile === east) {
      observations.push(f.demand.discardReason(west));
    }
  });
  f.lists.rendered.length = 0;
  f.demand.update();
  assert.deepEqual(observations, ['obsolete-lod', 'obsolete-lod']);
  assert.equal(f.demand.members.size, 0);
  f.demand.destroy();
});
it('keeps unselected and suspended demand unknown and reconciles after resume', () => {
  const f = fixture();
  const tile = f.root.northwestChild;
  assert.equal(f.demand.discardReason(tile), undefined);
  f.lists.rendered.push(tile);
  f.demand.update();
  const members = f.demand.members;
  f.demand.suspended = true;
  f.lists.rendered.length = 0;
  f.demand.update();
  assert.equal(f.demand.discardReason(tile), undefined);
  assert.equal(f.demand.members, members);
  assert.ok(members.has(tile));
  assert.equal(f.cancel.mock.callCount(), 0);
  f.demand.suspended = false;
  f.demand.update();
  assert.equal(f.demand.discardReason(tile), 'obsolete-lod');
  f.demand.destroy();
});
it('releases departure scratch while propagating the original cancellation failure', () => {
  const f = fixture();
  const west = f.root.northwestChild;
  const east = f.root.northeastChild;
  f.lists.rendered.push(west, east);
  f.demand.update();
  f.cancel.mock.mockImplementation((tile) => {
    if (tile === east) {
      throw new Error('cancel fault');
    }
  });
  f.lists.rendered.length = 0;
  assert.throws(() => f.demand.update(), /cancel fault/);
  assert.equal(f.demand.members.size, 0);
  assert.equal((f.demand as unknown as { _departed: unknown[] })._departed.length, 0);
  f.demand.destroy();
});
it('keeps reconciliation independent across tree instances', () => {
  const first = fixture();
  const second = fixture();
  first.lists.rendered.push(first.root.northwestChild);
  second.lists.rendered.push(second.root.northeastChild);
  for (let frame = 0; frame < 5; frame++) {
    first.demand.update();
    second.demand.update();
  }
  first.lists.rendered.length = 0;
  first.demand.update();
  assert.equal(first.demand.members.size, 0);
  assert.equal(second.demand.discardReason(second.root.northeastChild), undefined);
  first.demand.destroy();
  second.demand.destroy();
});
it('cancels only a departing workload, without evicting its ready cached content', () => {
  const f = fixture();
  const tile = f.root.northwestChild;
  tile.data = new Content();
  f.lists.rendered.push(tile);
  f.demand.update();
  f.lists.rendered.length = 0;
  f.demand.update();
  f.demand.update();
  assert.equal(f.cancel.mock.calls.filter((c) => c.arguments[0] === tile).length, 1);
  assert.equal(tile.data.released, 0);
  f.demand.destroy();
});
it('publishes owner destruction before cancellation and keeps it authoritative during suspension', () => {
  const f = fixture();
  const tile = f.root.northwestChild;
  f.lists.rendered.push(tile);
  f.demand.update();
  f.demand.suspended = true;
  f.cancel.mock.mockImplementation((retiring, reason) => {
    assert.equal(reason, 'owner-destroyed');
    assert.equal(f.demand.discardReason(retiring), 'owner-destroyed');
    assert.equal(f.demand.members.size, 0);
  });
  f.demand.destroy();
  assert.equal(f.demand.discardReason(f.otherRoot), 'owner-destroyed');
  assert.equal(f.cancel.mock.callCount(), 2);
});
