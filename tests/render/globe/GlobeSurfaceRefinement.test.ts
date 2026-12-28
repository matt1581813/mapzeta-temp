import assert from 'node:assert/strict';
import { it } from 'node:test';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { GlobeSurface } from '../../../src/render/features/globe/GlobeSurface.js';
import { EllipsoidSurfaceTile } from '../../../src/render/features/globe/EllipsoidSurfaceTile.js';
import { QuadtreeTile, TileLoadState } from '../../../src/render/features/globe/QuadtreeTile.js';
import { ResourceRequestError } from '../../../src/shared/data/ResourceRequest.js';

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

it('isolates remote terrain URL/network failures per tile without halting the GlobeSurface render loop', async () => {
  const scheme = new GeographicTilingScheme();
  const transientTile = QuadtreeTile.createLevelZeroTiles<EllipsoidSurfaceTile>(scheme)[0]!;
  const notFoundTile = QuadtreeTile.createLevelZeroTiles<EllipsoidSurfaceTile>(scheme)[1]!;
  let nextError: Error = new ResourceRequestError();
  const owner = Object.assign(Object.create(GlobeSurface.prototype), {
    _destroyed: false,
    _failure: undefined,
    _activeLoads: 0,
    _fillAdvanceNeeded: false,
    _view: { frameNumber: 100 },
    _configuration: { radii: [6378137, 6378137, 6356752.314245179] },
    _contents: new Set(),
    _rgbSource: {
      load() {
        return { id: 1, promise: Promise.reject(nextError), cancel() {}, setPriority() {} };
      },
    },
    _dispatchLoads() {},
  }) as unknown as {
    _failure: unknown;
    _loadTile(tile: QuadtreeTile<EllipsoidSurfaceTile>): Promise<void>;
  };

  // 1) Transient network failure schedules backoff retry and leaves _failure untouched.
  await owner._loadTile(transientTile);
  assert.equal(owner._failure, undefined);
  assert.equal(transientTile.state, TileLoadState.START);
  assert.equal(transientTile.data!.loadFailures, 1);
  assert.ok(transientTile.data!.retryFrame > 100);

  // 2) Permanent HTTP 404 marks only that tile FAILED without setting _failure.
  nextError = new ResourceRequestError(404);
  await owner._loadTile(notFoundTile);
  assert.equal(owner._failure, undefined);
  assert.equal(notFoundTile.state, TileLoadState.FAILED);
  assert.equal(notFoundTile.needsLoading, false);
});

it('permits direct target-level skipping on unloaded level>=1 DEM tiles inside source bounds', () => {
  const scheme = new GeographicTilingScheme();
  const root = QuadtreeTile.createLevelZeroTiles<EllipsoidSurfaceTile>(scheme)[1]!; // Eastern hemisphere [0..180°]
  const child = root.northwestChild; // [0..90°E, 0..90°N] (contains Alps [11,47,12,48])
  const outChild = root.southeastChild; // [90..180°E, -90..0°S] (outside Alps)
  const owner = Object.assign(Object.create(GlobeSurface.prototype), {
    _maximumTerrainLevel: 14,
    _rgbSource: {},
    _configuration: { terrain: { bounds: [11, 47, 12, 48] } },
  }) as GlobeSurface;

  // Level-0 root must finish before refining so global fallback always exists.
  root.state = TileLoadState.START;
  assert.equal(owner.canRefine(root), false);
  root.state = TileLoadState.DONE;
  assert.equal(owner.canRefine(root), true);

  // Unloaded level>=1 DEM tile inside bounds can skip directly to target SSE level, and coarsening
  // LOADING tiles keep refining so zoom-out retains already-rendered descendants until ready.
  child.state = TileLoadState.START;
  assert.equal(owner.canRefine(child), true);
  child.state = TileLoadState.LOADING;
  assert.equal(owner.canRefine(child), true);
  // FAILED tiles must never be refined past.
  child.state = TileLoadState.FAILED;
  assert.equal(owner.canRefine(child), false);

  // Unloaded tile outside bounded DEM region stays conservative until loaded.
  outChild.state = TileLoadState.START;
  assert.equal(owner.canRefine(outChild), false);
});

it('re-prepares owned uniform bindings when a borrowed fill publication retires during async preparation', async (t) => {
  const g = globalThis as unknown as { GPUBufferUsage?: Record<string, number> };
  const prevUsage = g.GPUBufferUsage;
  g.GPUBufferUsage ??= { VERTEX: 0x20, INDEX: 0x10, COPY_DST: 0x08 };
  t.after(() => {
    if (prevUsage === undefined) {
      delete g.GPUBufferUsage;
    } else {
      g.GPUBufferUsage = prevUsage;
    }
  });
  const { TileSurfacePublication } = await import(
    '../../../src/render/features/globe/TileSurfacePublication.js'
  );
  let allocatedSlots = 0;
  let releasedSlots = 0;
  let preparedBindings = 0;
  let releasedBindings = 0;
  const pages = {
    allocate: () => ({ id: ++allocatedSlots }),
    release: () => {
      releasedSlots++;
    },
  };
  const compiler = {
    prepare: async () => ({
      id: ++preparedBindings,
      records: [{ bindGroup: {} }, { bindGroup: {} }, { bindGroup: {} }, { bindGroup: {} }],
      bindGroups: [
        { index: 0, record: { bindGroup: {} }, dynamicOffsets: [] },
        { index: 1, record: { bindGroup: {} }, dynamicOffsets: [] },
        { index: 2, record: { bindGroup: {} }, dynamicOffsets: [] },
        { index: 3, record: { bindGroup: {} }, dynamicOffsets: [] },
      ],
      writeUniforms() {},
      setBindGroups() {},
    }),
    release: () => {
      releasedBindings++;
    },
  };
  const backend = {
    createBufferResource: () => ({
      getMappedRange: () => new ArrayBuffer(64),
      unmap() {},
    }),
    releaseBufferResource() {},
  };

  const makePub = (kind: 'fill' | 'terrain') =>
    new TileSurfacePublication(
      backend as never,
      pages as never,
      compiler as never,
      {} as never,
      {} as never,
      6,
      kind,
      'uint16'
    );

  const fillPub = makePub('fill');
  fillPub.createGeometry(new Float32Array(12), undefined, undefined);
  assert.equal(await fillPub.prepareDraw(undefined, [1, 1, 1, 1]), true);
  assert.equal(allocatedSlots, 1);
  assert.equal(preparedBindings, 1);

  const terrainPub = makePub('terrain');
  terrainPub.createGeometry(new Float32Array(12), undefined, fillPub);
  assert.equal(await terrainPub.prepareDraw(fillPub, [1, 1, 1, 1]), true);
  assert.equal(allocatedSlots, 1, 'Borrowed preparation must not allocate a duplicate uniform slot');

  // Simulate fill retirement happening while terrainPub was awaiting GPU/temporal prep.
  fillPub.destroy();
  assert.equal(releasedBindings, 1);
  assert.equal(releasedSlots, 1);

  // ensureValidBindings detects the retired borrow and cleanly allocates fresh owned bindings.
  const check = await terrainPub.ensureValidBindings(undefined, [1, 1, 1, 1]);
  assert.deepEqual(check, { valid: true, rebound: true });
  assert.equal(allocatedSlots, 2);
  assert.equal(preparedBindings, 2);

  terrainPub.commit(undefined, [0, 0, 0], [1, 1, 1, 1]);
  terrainPub.destroy();
  assert.equal(releasedBindings, 2);
  assert.equal(releasedSlots, 2);
});
