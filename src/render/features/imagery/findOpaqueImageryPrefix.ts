// Conservative coverage proof adapted from Cesium GlobeSurfaceTile (Apache-2.0).
// Exact original function and independently executed cases: artifacts/migration/imageryOcclusion/reference.
// Modification: Codex,2026-11-03 — a per-tile header proof (selected.opaque) now stands in for a source-wide hasAlphaChannel=false,
// and an optional transmittance cutoff lets several proven translucent full covers occlude what lies beneath them.
// Modification: Codex,2026-11-03 — coverage is judged per layer, not per association. A source tiling that differs from the terrain
// tiling splits one layer over several associations; together they can cover the tile although no single one does.

/** Existing association fields only; the collection supplies real selected GPU-ready images and their prepared coverage. */
export interface OpaqueImageryAssociation {
  readonly layer: {
    readonly configuration: { readonly show: boolean; readonly alpha: number };
    readonly source: { readonly source: { readonly hasAlphaChannel: boolean | undefined } } | undefined;
  };
  readonly selected: { readonly state: string; readonly opaque: boolean } | undefined;
  readonly selectedMapping:
    { readonly textureCoordinateRectangle: readonly [number, number, number, number] } | undefined;
}

/** One layer's contiguous association run and how much of the light below it that run blocks. */
export interface ImageryLayerCover {
  /** Index of the layer's first association; everything before it belongs to lower layers. */
  start: number;
  /** Layer alpha when the run is a proven complete opaque cover, otherwise 0. */
  opacity: number;
}

/** Floating tolerance on the summed cell area only. The outer edges keep Cesium's strict 0/1 comparison; inner cells share exact
 * boundaries, so only rounding (and the Mercator→geographic mask conversion of a reprojected ancestor) can move the sum.
 * A real inner gap is at least one skipped source cell. */
const COVER_AREA_EPSILON = 1e-9;
const _scratchCover: ImageryLayerCover = { start: 0, opacity: 0 };

/** Find the highest association below which the remaining light through the ordered stack is at most the cutoff.
 * @param associations Existing layer-ordered preparation records; one layer's associations are contiguous. Split/cutout/day/night alpha are not admitted by the current layer API.
 * @param transmittanceCutoff Remaining light at or below which lower layers are treated as hidden. 0 keeps the original exact proof: only a fully opaque cover hides anything.
 * @returns Number of preceding associations whose image demand may pause; always a layer boundary. Zero leaves every association required.
 * @throws No explicit errors for admitted preparation records. It neither allocates nor mutates them.
 */
export function findOpaqueImageryPrefix(
  associations: readonly OpaqueImageryAssociation[],
  transmittanceCutoff = 0
): number {
  let transmittance = 1;
  for (let last = associations.length - 1; last >= 0;) {
    const cover = imageryLayerCover(associations, last, _scratchCover);
    if (cover.start === 0) {
      return 0;
    }
    transmittance *= 1 - cover.opacity;
    if (transmittance <= transmittanceCutoff) {
      return cover.start;
    }
    last = cover.start - 1;
  }
  return 0;
}

/** Lower bound on how much of the light below one layer that layer blocks over the complete terrain tile.
 * The mapper emits a layer's cells from one source grid with shared edges and no overlap, so the clamped areas sum to 1 exactly when
 * they cover the tile; a skipped cell leaves the sum short. A single cell reduces to Cesium's original strict full-rectangle test.
 * @param associations Layer-ordered preparation records.
 * @param last Index of the layer's last association.
 * @param result Reused output record.
 * @returns result: the run start and the layer alpha when every association is ready, shown, proven alpha 255 everywhere (declared by its
 * source or by its own encoded header) and the run covers the whole tile; otherwise opacity 0.
 * @throws No explicit errors for admitted internal association records.
 */
export function imageryLayerCover(
  associations: readonly OpaqueImageryAssociation[],
  last: number,
  result: ImageryLayerCover
): ImageryLayerCover {
  const layer = associations[last]!.layer;
  const declaredOpaque = layer.source!.source.hasAlphaChannel === false;
  let start = last;
  let area = 0;
  let west = 1;
  let south = 1;
  let east = 0;
  let north = 0;
  let proven = layer.configuration.show;
  for (; start >= 0; start--) {
    const association = associations[start]!;
    if (association.layer !== layer) {
      break;
    }
    if (!proven) {
      continue;
    }
    const selected = association.selected;
    if (selected?.state !== 'ready' || (!declaredOpaque && !selected.opaque)) {
      proven = false;
      continue;
    }
    const rectangle = association.selectedMapping!.textureCoordinateRectangle;
    west = Math.min(west, rectangle[0]);
    south = Math.min(south, rectangle[1]);
    east = Math.max(east, rectangle[2]);
    north = Math.max(north, rectangle[3]);
    area +=
      Math.max(0, Math.min(1, rectangle[2]) - Math.max(0, rectangle[0])) *
      Math.max(0, Math.min(1, rectangle[3]) - Math.max(0, rectangle[1]));
  }
  result.start = start + 1;
  result.opacity =
    proven && west <= 0 && south <= 0 && east >= 1 && north >= 1 && area >= 1 - COVER_AREA_EPSILON
      ? layer.configuration.alpha
      : 0;
  return result;
}
