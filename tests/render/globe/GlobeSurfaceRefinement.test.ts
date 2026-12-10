import assert from 'node:assert/strict';
import { it } from 'node:test';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import { EllipsoidSurfaceTile } from '../../../src/render/features/globe/EllipsoidSurfaceTile.js';
import { QuadtreeTile, TileLoadState } from '../../../src/render/features/globe/QuadtreeTile.js';

/** Exercise the real provider predicate with real tile metadata; GPU preparation is deliberately still pending. */
it('does not refine CPU-ready terrain before its native publication completes', () => {
  const scheme = new GeographicTilingScheme();
  const tile = QuadtreeTile.createLevelZeroTiles<EllipsoidSurfaceTile>(scheme)[0]!;
  // The creation-time source refinement ceiling is provided without substituting GPU execution. The real content constructor only prepares geographic bounds and its resource descriptor.
  const owner = Object.assign(Object.create(GlobeSurface.prototype), {
    _maximumTerrainLevel: 30,
  }) as GlobeSurface;
  const data = new EllipsoidSurfaceTile(owner, tile, [6378137, 6378137, 6356752.314245179]);
  tile.data = data;
  tile.state = TileLoadState.LOADING;
  data.terrainReady = true;
  assert.equal(
    owner.canRefine(tile),
    false,
    'CPU return must not let traversal abandon its still-pending GPU publication'
  );
  tile.renderable = true;
  assert.equal(owner.canRefine(tile), false, 'A drawable fill does not complete the pending native terrain');
  tile.state = TileLoadState.DONE;
  assert.equal(owner.canRefine(tile), true);
  tile.state = TileLoadState.FAILED;
  assert.equal(owner.canRefine(tile), false);
  const limit = new QuadtreeTile<EllipsoidSurfaceTile>({ x: 0, y: 0, level: 30, tilingScheme: scheme });
  limit.state = TileLoadState.DONE;
  assert.equal(owner.canRefine(limit), false);
});
