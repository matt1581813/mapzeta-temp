import { readFileSync } from 'node:fs';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { findOpaqueImageryPrefix } from '../../../src/render/features/imagery/findOpaqueImageryPrefix.js';
import type { OpaqueImageryAssociation } from '../../../src/render/features/imagery/findOpaqueImageryPrefix.js';

interface Fixture {
  name: string;
  layers: {
    ready: boolean;
    hasAlphaChannel?: boolean;
    show: boolean;
    alpha: number;
    mask: [number, number, number, number];
  }[];
  prefix: number;
}
const fixtures = (
  JSON.parse(readFileSync('tests/fixtures/imageryOcclusion/nativeProof.json', 'utf8')) as { cases: Fixture[] }
).cases;
for (const fixture of fixtures) {
  it('retains native opaque coverage proof: ' + fixture.name, () => {
    const associations: OpaqueImageryAssociation[] = fixture.layers.map((layer) => ({
      layer: {
        configuration: { show: layer.show, alpha: layer.alpha },
        source: { source: { hasAlphaChannel: layer.hasAlphaChannel } },
      },
      selected: { state: layer.ready ? 'ready' : 'loading', opaque: false },
      selectedMapping: { textureCoordinateRectangle: layer.mask },
    }));
    const before = structuredClone(associations);
    assert.equal(findOpaqueImageryPrefix(associations), fixture.prefix);
    assert.deepEqual(associations, before);
  });
}
