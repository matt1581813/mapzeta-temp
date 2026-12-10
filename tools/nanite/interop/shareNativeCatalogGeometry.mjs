import assert from 'node:assert/strict';

/** Keep one transport description per geometry. Placements retain their own IDs, materials and groups. */
export function shareNativeCatalogGeometry(catalog) {
  const resources = _share(catalog.resources, ({ geometryId, open }) => geometryId ?? open.directory.url);
  const glass = _share(
    catalog.glass,
    ({ geometryId, request }) => geometryId ?? JSON.stringify([request.positions.url, request.indices.url])
  );
  catalog.resources = resources;
  catalog.glass = glass;
}

function _share(rows, geometryKey) {
  const geometry = new Map();
  const placementIds = new Set();
  for (const row of rows) {
    for (const placement of [row, ...(row.instances ?? [])]) {
      assert.ok(!placementIds.has(placement.id), 'Repeated placement ' + placement.id);
      placementIds.add(placement.id);
    }
    const key = geometryKey(row);
    const owner = geometry.get(key);
    if (owner === undefined) {
      geometry.set(key, row.instances === undefined ? row : { ...row, instances: [...row.instances] });
      continue;
    }
    const { id, mesh, segment } = row;
    const first = { id, mesh, ...(segment === undefined ? {} : { segment }) };
    geometry.set(key, { ...owner, instances: [...(owner.instances ?? []), first, ...(row.instances ?? [])] });
  }
  return [...geometry.values()];
}

