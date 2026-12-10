// Original Cesium public identities (Apache-2.0; CesiumJS Contributors).
/** Cesium native tone operators; these values do not select UE Film or enable HDR themselves. */
export const Tonemapper = Object.freeze({
  REINHARD: 'REINHARD',
  MODIFIED_REINHARD: 'MODIFIED_REINHARD',
  FILMIC: 'FILMIC',
  ACES: 'ACES',
  PBR_NEUTRAL: 'PBR_NEUTRAL',
} as const);
export type Tonemapper = (typeof Tonemapper)[keyof typeof Tonemapper];
/**
 * @param value Newly received tone identity.
 * @returns Whether it is one of the original five Cesium operators, checked only at configuration ingress.
 */
export function validateTonemapper(value: unknown): value is Tonemapper {
  return (
    value === Tonemapper.REINHARD ||
    value === Tonemapper.MODIFIED_REINHARD ||
    value === Tonemapper.FILMIC ||
    value === Tonemapper.ACES ||
    value === Tonemapper.PBR_NEUTRAL
  );
}
