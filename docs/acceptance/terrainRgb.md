# Terrain-RGB loading and geometric normals

Date: 2026-11-10. Implementation is an optional terrain source. Current local functional gates pass; the latest direct MapLibre convergence gate is blocked in native Fetch/response delivery. Formal distribution is not promoted.

## Public API

```ts
const terrain = new TerrainRgbProvider({
  url: 'https://demotiles.maplibre.org/terrain-tiles/{z}/{x}/{y}.png',
  tileSize: 512,
  maximumLevel: 12,
  heightReference: 'source',
  bounds: [11, 47, 12, 48],
  heightRange: [-10000, 9000],
  gridSize: 65,
  scheme: 'xyz',
});

const viewer = await Viewer.create('map', {
  terrain,
  globe: { enableLighting: true },
});
```

| Parameter | Meaning |
|---|---|
| Encoding | The provider supplies the internal `kind:'terrainRgb'`. Fixed Mapbox Terrain-RGB encoding: `-10000 + (R*65536+G*256+B)*0.1` metres. Terrarium is a different format. |
| `url` | PNG URL template, including `{z}`, `{x}`, `{y}`. Relative URLs use the existing resource environment. No key is embedded or borrowed by the engine. |
| `tileSize` | Actual raster width/height; power of two, 8..1024. MapLibre's frozen samples are 512px. This is independent of mesh resolution. |
| `maximumLevel` | Highest native source raster level, 0..28. The geographic geometry tree can subdivide up to two additional levels against the same source raster, capped at 30. No nonexistent source levels are requested. |
| `heightReference` | Required: `ellipsoid` for known ellipsoidal heights; `source` preserves source numbers as visual height offsets without claiming geodetic correctness. No EGM/datum conversion is performed. MapLibre's datum has not been verified. |
| `scheme` | Default `xyz`; `tms` flips only the HTTP row address. Internal sampling remains north-to-south XYZ. |
| `gridSize` | Default65, or17/33/129: vertices along one surface edge, including both endpoints. Four skirts are additional. |
| `heightRange` | Conservative source min/max metres for unloaded bounds. Default is the full encoding range. A useful trustworthy range reduces overly broad bounds; it is not an arbitrary visual clamp. Endpoint representations are expanded once to include float32 storage rounding; sample checks do not accept an extra 0.1m tolerance. Out-of-range samples fail preparation. |
| `bounds` | Degree W/S/E/N coverage within WebMercator, default the full Mercator domain. Outside declared coverage, the explicit globe background is the zero-height ellipsoid; missing/NoData inside coverage never silently becomes zero. Antimeridian-crossing source bounds are not admitted in this slice. |

The source is a creation-time identity; `globe.configure` does not mutate it. Viewer ready is still different from `globe.tilesLoaded`. Use the actual Alps camera; the regional MapLibre fixture is not evidence of worldwide coverage.

## Implementation ownership

- Main captures the immutable configuration; no terrain calculation or GPU execution moves there.
- Scene retains the geographic quadtree, frustum/horizon selection, cancellation, source requests and atomic GPU publication. HTTP uses the existing ResourceClient sharing/server admission. DEM work is limited to four simultaneous tile preparations.
- Resource Worker decodes numerical PNG samples directly with bounded deflate output and CRC checks. PNG gamma/ICC, color transforms, canvas and alpha premultiplication never touch height channels. Initial formats are noninterlaced 8-bit RGB/RGBA PNG; transparent zero alpha becomes NoData and fails an intersecting mesh.
- Resource Worker resamples scalar heights, computes double-precision ECEF tangents/normals, min/max and native ellipsoid horizon metadata. Terrain grids retain the original XYZ/UV layout; a separate ECEF normal stream uses vertex slot2 and no additional texture binding.
- Terrain-RGB regular grids share one correctly sized immutable index/edge set per Globe; temporary arbitrary fill fans keep their own topology. Original zero-height 16x16/shared-index terrain remains unchanged. Temporary fill normals are generated only for the real DEM path.
- Source Blob storage is bounded16MiB; Resource-channel decoded raster storage64MiB. Native job tails remain accounted until completion after cancellation. Decoded raster cache retires with Resource Worker; removing a globe frees its Scene Blob/cache/geometry but does not claim this channel-level cache is empty.
- These internal caches are distinct from the opt-in generic IndexedDB policy. A public Terrain-RGB persistent-policy binding is not part of this slice.

## Normal continuity

1. Pixel-center addressing and the normal/bilinear stencil use a globally addressed two-pixel halo, including neighboring tiles and corners; raw RGB is never interpolated as an encoded integer color.
2. Source normal fields are immutable. Each publication owns two reusable normal work arrays and one GPU normal buffer.
3. Each native DEM tile waits for its finite height/normal footprint before atomic publication; ancestor/fill geometry remains visible while it waits. Per-raster progressive publication with later border-only repair is not implemented. Actual drawn covers are reconciled coarse-first. Fine borders interpolate the actual coarse edge without normalizing each inserted vertex; lighting normalizes after raster interpolation. Corners have a deterministic common owner, including wrapped longitude. A one-vertex interior band and skirt copies prevent a sharp normal transition at the repaired border.
4. Initial full-cover-per-edge-vertex scanning was rejected after the live convergence timeout. Current reconciliation indexes numeric level/row/column cells and queries each edge's neighbor once, plus its corners. Stable frames compare actual drawable publication identities. Unrelated hidden geometry publications do not rebuild normals; selected fills retired during demand reconciliation are excluded, matching the existing draw collector.
5. Changed GPU normal contents invalidate the terrain temporal material token once. Actual source/normal buffers remain valid in cached RenderBundles. Geometry cracks retain the existing skirt/fill/ancestor mechanisms; this is not a claim of a new exact watertight mixed-LOD tessellator.

## Evidence and commands

Baseline and complete original source copies: `artifacts/migration/terrainRgb/baseline/manifest.json`.

```text
node --max-old-space-size=2048 tools/runUnitTests.mjs tools/terrainRgbConfig.json
node --max-old-space-size=2048 tools/typecheck.mjs tools/terrainRgbConfig.json
node --max-old-space-size=2048 tools/build.mjs tools/terrainRgbConfig.json
node --max-old-space-size=2048 tools/runTerrainRgbAcceptance.mjs tools/terrainRgbConfig.json
node --max-old-space-size=2048 tools/runTerrainRgbAcceptance.mjs tools/terrainRgbLiveConfig.json
```

Build output is isolated under `.tmp/.build/terrainRgb/product`; formal `dist` is not replaced. Source-built observation Workers use the real production runtime and resource implementation, plus a test-only explicit inspection port. The ordinary compiled Worker entry is tested separately.

Retain all logs and failed browser reports, including: initial missing-module test availability result; coarse RTC float32 precision assertion correction; protocol/source-ceiling fixture adaptation; initial browser HDR field misspelling; live light tuple fixture correction; live convergence timeout before the indexed seam algorithm. None is silently reclassified as a pass.

Not covered by this feature gate: Quantized-mesh; new model/HZB occlusion; orthometric-to-ellipsoidal conversion; automatic TileJSON discovery; arbitrary PNG/WebP encodings; full 20/100-layer performance/GC; full-project regression, packaging or formal Worker promotion.

Rollback: restore only the changed original paths from the baseline after checking for later user edits; new files are listed in the final delivery manifest. Use the user's same-drive recovery script for removal. No Git repository is initialized and no files are permanently deleted.

## Final verification and remaining gate

- **291/291 focused CPU tests pass**, including the original ellipsoid/fill assertions, actual Backend/RenderBundle contracts, PNG decoding, a nonflat real DEM, TMS transport/caching, float32 range admission, same/mixed LOD edges/corners/date-line, stable-cover reuse and missing-publication retirement.
- **Four strict TypeScript projects pass**. The final isolated SDK/Scene/Resource build verifies483 source inputs. Entry dependency isolation remains enforced; no renderer/resource execution code enters main, and neither Worker imports main/widgets.
- Final local ordinary Viewer/native acceptance: `artifacts/migration/terrainRgb/finalNative.log` points to the exact retained report. Actual2560x1440, real OffscreenCanvas, Worker rAF, WebGPU and compositor; source-built probes plus ordinary built Worker entry; real relief/normal streams/shared indices; one imagery layer, Cesium/UE HDR, TAA,24 new stable frames without buffer/texture/bind-group growth, cancellation/recovery, GPU/request zero and four real Worker closures.
- Final original ellipsoid/model-depth acceptance: `artifacts/migration/terrainRgb/finalEllipsoid.log`. Original frozen512x384 geometry fixture and its assertions remain at their original size; this is not a physical-resolution performance comparison.
- Earlier direct MapLibre window `browser/2026-11-10T05-35-44.319Z/results.json` passed:52 drawn tiles at levels10..12, queried source height1264.642758732963m, Cesium/UE/TAA and clean retirement. Its final initialization-frame timestamp was14497.7ms; this is an approximate observation, not a standardized loading stopwatch or performance acceptance. This run predates final shared-index/high-level-address/lifecycle/range corrections and is **not full current-source acceptance**.
- The latest direct-service report `browser/2026-11-10T05-55-51.333Z/results.json` failed the unchanged60s readiness deadline. Explicit test-only probes found **three native fetch jobs**, zero decoding jobs, empty publication/admission queues, and continued Scene frames. Waiting URLs were `/10/545/358.png`, `/10/543/359.png`, `/11/1088/717.png` on the public MapLibre host. This bounds the remaining wait to native Fetch/response delivery; it does not distinguish server, network, browser connection or body delivery. Stop repeating public requests. Recheck this single gate after that environment recovers.
- No mobile/20-layer/100-layer/GC/long-tail performance, full project regression, distribution install or formal Worker promotion is claimed.

## Corrections found before delivery

1. The initial DEM SSE estimate incorrectly used full grid spacing. The implementation now follows the frozen original Cesium heightmap estimator with quality0.25 and **the actual generated grid width**, rather than the512px source image. This deliberately changes the earlier candidate's refinement; it is not a pixel-identical speedup claim. The estimator remains an estimate, not a measured maximum surface deviation. Skirt depth retains its separate geometric-spacing rule.
2. Composite numeric raster keys `y*tileCount+x` collided at supported high source levels. A failing level28 test returned1000 instead of1500m. Nested exact row/column keys fix it without lowering the advertised range.
3. Culling metadata now adopts with the actual GPU publication, preserving visibility of an older fill while CPU/native preparation is pending.
4. The new normal stream participates in RenderBundle identity and reverse resource dependencies; replacing only a normal buffer re-records, and its retirement invalidates the cache. The direct reference encoder is API-adapted to bind optional slot2, preserving original behavior when it is absent.
5. The normal continuity owner must accept a selected fill retired before collection. Necessity: demand/LRU reconciliation can remove its publication after selection; the existing draw collector already skips it. Cost: one pointer/state check per candidate with no type/range checks, serialization or stable-frame allocation. Entry validation cannot prevent a later lifecycle transition. A retained red test reproduced the former undefined-normal access.

A public persistent-cache-policy binding, automatic TileJSON discovery, progressive border-only DEM publication and broader performance acceptance remain follow-up work. Quantized-mesh, physical ground materials and common HZB are separate subsequent features.
