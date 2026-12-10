import { it } from 'node:test';
import assert from 'node:assert/strict';
import {
  findOpaqueImageryPrefix,
  imageryLayerCover,
} from '../../../src/render/features/imagery/findOpaqueImageryPrefix.js';
import type { OpaqueImageryAssociation } from '../../../src/render/features/imagery/findOpaqueImageryPrefix.js';

interface Cover {
  alpha: number;
  opaque?: boolean;
  hasAlphaChannel?: boolean;
  ready?: boolean;
  show?: boolean;
  mask?: [number, number, number, number];
}
/** Build the real collection-shaped record; the functions under test only read it. */
function association(cover: Cover): OpaqueImageryAssociation {
  return {
    layer: {
      configuration: { show: cover.show ?? true, alpha: cover.alpha },
      source: { source: { hasAlphaChannel: cover.hasAlphaChannel ?? true } },
    },
    selected: { state: cover.ready === false ? 'loading' : 'ready', opaque: cover.opaque ?? false },
    selectedMapping: { textureCoordinateRectangle: cover.mask ?? [0, 0, 1, 1] },
  };
}

it('accepts a per-tile header proof in place of a source-wide hasAlphaChannel=false', () => {
  assert.equal(
    findOpaqueImageryPrefix([
      association({ alpha: 1 }),
      association({ alpha: 0.5 }),
      association({ alpha: 1, opaque: true }),
      association({ alpha: 0.3 }),
    ]),
    2
  );
  assert.equal(
    findOpaqueImageryPrefix([association({ alpha: 1 }), association({ alpha: 1, opaque: false })]),
    0
  );
  assert.equal(
    findOpaqueImageryPrefix([association({ alpha: 1 }), association({ alpha: 1, hasAlphaChannel: false })]),
    1
  );
});
it('does not let an unready, hidden or partial per-tile proof hide lower layers', () => {
  for (const cover of [
    { alpha: 1, opaque: true, ready: false },
    { alpha: 1, opaque: true, show: false },
    { alpha: 1, opaque: true, mask: [0, 0, 0.999, 1] as [number, number, number, number] },
  ]) {
    assert.equal(findOpaqueImageryPrefix([association({ alpha: 1 }), association(cover)]), 0);
  }
});
it('keeps the exact opaque-only proof when the cutoff is 0, however many translucent covers stack', () => {
  const stack = [
    association({ alpha: 1 }),
    ...Array.from({ length: 500 }, () => association({ alpha: 0.08, opaque: true })),
  ];
  assert.equal(findOpaqueImageryPrefix(stack), 0);
  assert.equal(findOpaqueImageryPrefix(stack, 0), 0);
});
it('hides layers once the remaining light through proven full covers reaches the cutoff', () => {
  const cutoff = 1 / 510;
  const count = 100;
  const stack = [
    association({ alpha: 1 }),
    ...Array.from({ length: count - 1 }, () => association({ alpha: 0.08, opaque: true })),
  ];
  // Count of top covers whose combined remaining light first reaches the cutoff.
  let covers = 0;
  let remaining = 1;
  while (remaining > cutoff) {
    remaining *= 0.92;
    covers++;
  }
  assert.equal(findOpaqueImageryPrefix(stack, cutoff), count - covers);
  assert.ok(0.92 ** (covers - 1) > cutoff && 0.92 ** covers <= cutoff);
});
it('counts only proven full covers toward the cutoff', () => {
  const unproven = [
    association({ alpha: 1 }),
    ...Array.from({ length: 200 }, () => association({ alpha: 0.5 })),
  ];
  assert.equal(findOpaqueImageryPrefix(unproven, 0.01), 0);
  const partial = [
    association({ alpha: 1 }),
    ...Array.from({ length: 200 }, () => association({ alpha: 0.5, opaque: true, mask: [0.5, 0, 1, 1] })),
  ];
  assert.equal(findOpaqueImageryPrefix(partial, 0.01), 0);
  const mixed = [
    association({ alpha: 1 }),
    association({ alpha: 0.9, opaque: true }),
    association({ alpha: 0.9 }),
    association({ alpha: 0.9, opaque: true }),
  ];
  assert.equal(findOpaqueImageryPrefix(mixed, 0.01), 1);
});
/** One layer split over several source cells, as a source tiling that differs from the terrain tiling produces. */
function split(
  cover: Omit<Cover, 'mask'>,
  masks: readonly [number, number, number, number][],
  overrides: Partial<Cover>[] = []
): OpaqueImageryAssociation[] {
  const first = association({ ...cover, mask: masks[0]! });
  const layer = first.layer;
  return masks.map((mask, index) => {
    const record = association({ ...cover, ...overrides[index], mask });
    return { ...record, layer };
  });
}
const quarters: [number, number, number, number][] = [
  [0, 0, 0.5, 0.5],
  [0.5, 0, 1, 0.5],
  [0, 0.5, 0.5, 1],
  [0.5, 0.5, 1, 1],
];
it('reports layer alpha as the cover opacity only for a proven complete cover', () => {
  const cover = (records: OpaqueImageryAssociation[]) =>
    imageryLayerCover(records, records.length - 1, { start: -1, opacity: -1 }).opacity;
  assert.equal(cover([association({ alpha: 0.25, opaque: true })]), 0.25);
  assert.equal(cover([association({ alpha: 0.25 })]), 0);
  assert.equal(cover([association({ alpha: 0.25, hasAlphaChannel: false })]), 0.25);
});
it("treats one layer's cells together: their union may cover the tile although no single cell does", () => {
  const stack = [association({ alpha: 1 }), ...split({ alpha: 1, opaque: true }, quarters)];
  assert.equal(findOpaqueImageryPrefix(stack), 1);
  const result = imageryLayerCover(stack, stack.length - 1, { start: -1, opacity: -1 });
  assert.equal(result.start, 1);
  assert.equal(result.opacity, 1);
});
it('refuses a split layer with a missing cell, an unready cell or an unproven cell', () => {
  assert.equal(
    findOpaqueImageryPrefix([
      association({ alpha: 1 }),
      ...split({ alpha: 1, opaque: true }, quarters.slice(0, 3)),
    ]),
    0
  );
  assert.equal(
    findOpaqueImageryPrefix([
      association({ alpha: 1 }),
      ...split({ alpha: 1, opaque: true }, quarters, [{}, {}, { ready: false }]),
    ]),
    0
  );
  assert.equal(
    findOpaqueImageryPrefix([
      association({ alpha: 1 }),
      ...split({ alpha: 1, opaque: true }, quarters, [{}, { opaque: false }]),
    ]),
    0
  );
});
it('multiplies transmittance once per split layer and returns a layer boundary', () => {
  const cutoff = 1 / 510;
  const count = 100;
  const stack = [association({ alpha: 1 })];
  for (let layer = 1; layer < count; layer++) {
    stack.push(...split({ alpha: 0.08, opaque: true }, quarters));
  }
  let covers = 0;
  let remaining = 1;
  while (remaining > cutoff) {
    remaining *= 0.92;
    covers++;
  }
  assert.equal(findOpaqueImageryPrefix(stack, cutoff), 1 + (count - 1 - covers) * quarters.length);
});
