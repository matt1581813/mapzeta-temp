import assert from 'node:assert/strict';
import test from 'node:test';
import { shareNativeCatalogGeometry } from './shareNativeCatalogGeometry.mjs';

const geometry = { pageCount: 2, root: { url: 'root' }, details: [{ url: 'detail' }] };
const open = { directory: { url: 'directory' }, geometry };

test('one geometry retains placements and their publication groups across catalogs', () => {
  const first = { id: '05:mesh', segment: '05', open, mesh: { translation: [0, 0, 0] } };
  const second = { id: '06:mesh', segment: '06', open, mesh: { translation: [1, 0, 0] } };
  const third = { id: '06:mesh@1', segment: '06', mesh: { translation: [2, 0, 0] } };
  const glass = { positions: { url: 'positions' }, indices: { url: 'indices' } };
  const catalog = {
    resources: [first, { ...second, instances: [third] }],
    glass: [
      { id: '05:glass', segment: '05', request: glass, mesh: first.mesh },
      { id: '06:glass', segment: '06', request: glass, mesh: second.mesh },
    ],
  };
  shareNativeCatalogGeometry(catalog);
  assert.deepEqual(catalog.resources, [
    { ...first, instances: [{ id: second.id, segment: second.segment, mesh: second.mesh }, third] },
  ]);
  assert.deepEqual(catalog.glass, [
    {
      id: '05:glass',
      segment: '05',
      request: glass,
      mesh: first.mesh,
      instances: [{ id: '06:glass', segment: '06', mesh: second.mesh }],
    },
  ]);
});

test('different directory paths own separate streams', () => {
  const catalog = {
    resources: [
      { id: 'mesh', open },
      { id: 'other', open: { ...open, directory: { url: 'other-directory' } } },
    ],
    glass: [],
  };
  shareNativeCatalogGeometry(catalog);
  assert.equal(catalog.resources.length, 2);
});
