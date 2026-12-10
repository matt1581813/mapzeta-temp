import { Cartesian2, Ellipsoid, Rectangle } from '@cesium/core';
import { captureResourceFields } from '../data/ResourceRequest.js';
import { readEllipsoidRadii } from '../data/EllipsoidTile.js';
import { GeographicTilingScheme } from './GeographicTilingScheme.js';
import { WebMercatorTilingScheme } from './WebMercatorTilingScheme.js';

interface TilingSchemeBase {
  readonly radii: readonly [number, number, number];
  readonly numberOfLevelZeroTilesX: number;
  readonly numberOfLevelZeroTilesY: number;
}
/** Complete numeric identity; geographic extents are radians, Mercator native extents are metres. */
export type TilingSchemeDescriptor =
  | (TilingSchemeBase & {
      readonly kind: 'geographic';
      readonly rectangle: readonly [number, number, number, number];
    })
  | (TilingSchemeBase & {
      readonly kind: 'web-mercator';
      readonly rectangleSouthwestInMeters: readonly [number, number];
      readonly rectangleNortheastInMeters: readonly [number, number];
    });
const geographicFields = new Set([
  'kind',
  'radii',
  'numberOfLevelZeroTilesX',
  'numberOfLevelZeroTilesY',
  'rectangle',
]);
const mercatorFields = new Set([
  'kind',
  'radii',
  'numberOfLevelZeroTilesX',
  'numberOfLevelZeroTilesY',
  'rectangleSouthwestInMeters',
  'rectangleNortheastInMeters',
]);

/** Admit a complete tiling identity at a public/wire data boundary.
 * @param value Plain numeric descriptor with kind, radii, root dimensions and projection-specific extent.
 * @returns Detached immutable descriptor, preserving every constructor setting.
 * @throws TypeError for unknown projection, malformed fields or invalid extent/root dimensions.
 */
export function readTilingSchemeDescriptor(value: unknown): TilingSchemeDescriptor {
  const raw = captureResourceFields(
    value,
    new Set([...geographicFields, ...mercatorFields]),
    'tiling scheme'
  );
  if (raw.kind !== 'geographic' && raw.kind !== 'web-mercator') {
    throw new TypeError('Unsupported tiling scheme kind.');
  }
  const allowed = raw.kind === 'geographic' ? geographicFields : mercatorFields;
  for (const field of Object.keys(raw)) {
    if (!allowed.has(field)) {
      throw new TypeError('Unsupported tiling scheme field: ' + field);
    }
  }
  const x = raw.numberOfLevelZeroTilesX;
  const y = raw.numberOfLevelZeroTilesY;
  if (
    typeof x !== 'number' ||
    !Number.isSafeInteger(x) ||
    x < 1 ||
    typeof y !== 'number' ||
    !Number.isSafeInteger(y) ||
    y < 1
  ) {
    throw new TypeError('Tiling root counts must be positive safe integers.');
  }
  const radii = readEllipsoidRadii(raw.radii);
  if (raw.kind === 'geographic') {
    const r = _coordinates(raw.rectangle, 4, 'rectangle');
    if (
      Math.abs(r[0]!) > Math.PI ||
      Math.abs(r[2]!) > Math.PI ||
      Math.abs(r[1]!) > Math.PI / 2 ||
      Math.abs(r[3]!) > Math.PI / 2 ||
      r[1]! >= r[3]! ||
      r[0] === r[2]
    ) {
      throw new TypeError('Geographic tiling rectangle must have valid radians and positive area.');
    }
    return Object.freeze({
      kind: 'geographic',
      radii,
      numberOfLevelZeroTilesX: x,
      numberOfLevelZeroTilesY: y,
      rectangle: Object.freeze(r) as readonly [number, number, number, number],
    });
  }
  const sw = _coordinates(raw.rectangleSouthwestInMeters, 2, 'southwest');
  const ne = _coordinates(raw.rectangleNortheastInMeters, 2, 'northeast');
  if (sw[0]! >= ne[0]! || sw[1]! >= ne[1]!) {
    throw new TypeError('Mercator tiling rectangle must have positive metre extent.');
  }
  return Object.freeze({
    kind: 'web-mercator',
    radii,
    numberOfLevelZeroTilesX: x,
    numberOfLevelZeroTilesY: y,
    rectangleSouthwestInMeters: Object.freeze(sw) as readonly [number, number],
    rectangleNortheastInMeters: Object.freeze(ne) as readonly [number, number],
  });
}

/** Reconstruct the receiver's own mathematical object once at source creation.
 * @param descriptor Admitted complete numeric identity; no class instance crosses the Worker channel.
 * @returns Geographic or Mercator implementation with the original custom roots, ellipsoid and extent.
 * @throws Constructor errors for a retired/invalid source contract; no frame-time work is added.
 */
export function createTilingScheme(
  descriptor: TilingSchemeDescriptor
): GeographicTilingScheme | WebMercatorTilingScheme {
  const options = {
    ellipsoid: new Ellipsoid(...descriptor.radii),
    numberOfLevelZeroTilesX: descriptor.numberOfLevelZeroTilesX,
    numberOfLevelZeroTilesY: descriptor.numberOfLevelZeroTilesY,
  };
  return descriptor.kind === 'geographic'
    ? new GeographicTilingScheme({ ...options, rectangle: new Rectangle(...descriptor.rectangle) })
    : new WebMercatorTilingScheme({
        ...options,
        rectangleSouthwestInMeters: new Cartesian2(...descriptor.rectangleSouthwestInMeters),
        rectangleNortheastInMeters: new Cartesian2(...descriptor.rectangleNortheastInMeters),
      });
}

/**
 * @private Validate newly received coordinate tuples only; internal tile calculations consume the admitted descriptor.
 */
function _coordinates(value: unknown, length: number, name: string): number[] {
  if (
    !Array.isArray(value) ||
    value.length !== length ||
    value.some((item) => typeof item !== 'number' || !Number.isFinite(item))
  ) {
    throw new TypeError('Invalid tiling ' + name + ' coordinates.');
  }
  return value.slice() as number[];
}
