import type {
  CloudCrownProfile,
  CloudCycloneConfiguration,
  CloudGlobalMapChannel,
  CloudGlobalMapConfiguration,
  CloudRegionalSeaConfiguration,
} from '../../../../shared/volume/Clouds.js';
import type { CloudParameters } from './CloudParameters.js';
import { expandCloudShellForCyclones } from './CloudCycloneVolume.js';
import { expandCloudShellForRegionalSea } from './CloudRegionalSeaVolume.js';

/** The scalar-map controls share the final aligned row of the uniform. */
export const CLOUD_GLOBAL_MAP_UNIFORM_BYTES = 128;
export const CLOUD_GLOBAL_LOCAL_SHADOW_MAX_HEIGHT = 100_000;
const channelIndex: Readonly<Record<CloudGlobalMapChannel, number>> = {
  luminance: 0,
  alpha: 1,
  r: 2,
  g: 3,
  b: 4,
  rgba: 5,
};
const lower = [750, 1200, 7800, 9600] as const;
const upper = [2600, 9200, 11200, 12800] as const;
// Vertical stretch at weak/strong lift and the corresponding lift thresholds.
const crownStretch = {
  original: [1, 1, 0, 1],
  lowDeck: [0.37, 0.7, 0.24, 0.72],
  localLift: [0.34, 1.18, 0.46, 0.80],
  rolling: [0.62, 1.85, 0.29, 0.74],
  isolatedPeaks: [0.25, 0.46, 0.52, 0.75],
} as const satisfies Record<CloudCrownProfile, readonly [number, number, number, number]>;
export const GLOBAL_CLOUD_DEFAULT_SHADOW_TOP = upper[1];
const scalarShell = Object.freeze({ minimumHeight: lower[0], maximumHeight: upper[2] });
const parcelShell = Object.freeze({ minimumHeight: 750, maximumHeight: 2950 });
const rgbaShell = Object.freeze({ minimumHeight: lower[0], maximumHeight: upper[3] });

export type CloudShellBounds = Pick<CloudParameters, 'minimumHeight' | 'maximumHeight'>;

/** One admission decision selects both the physical shell and its compiled consumer. */
export function usesPlanetCloud(
  map: CloudGlobalMapConfiguration | undefined,
  defaultLayers: boolean,
  hasMap: boolean,
  cyclones: readonly CloudCycloneConfiguration[] | undefined,
  regionalSea: CloudRegionalSeaConfiguration | undefined,
  hasRegionalSea: boolean,
  allowParcel: boolean
): boolean {
  return (
    allowParcel &&
    map?.enabled === true &&
    hasMap &&
    defaultLayers &&
    map.channel !== 'rgba' &&
    !cyclones?.length &&
    (!hasRegionalSea || regionalSea?.enabled === false)
  );
}

/** CPU shell bounds shared by native ray and temporal geometry. */
export function globalCloudShell(
  map: CloudGlobalMapConfiguration | undefined,
  defaultLayers: boolean,
  width: number,
  density: CloudParameters,
  cyclones?: readonly CloudCycloneConfiguration[],
  regionalSea?: CloudRegionalSeaConfiguration,
  hasRegionalSea = false,
  allowParcel = true
): CloudShellBounds {
  const base =
    map?.enabled !== true || width === 0 || !defaultLayers
      ? density
      : map.channel === 'rgba'
        ? rgbaShell
        : usesPlanetCloud(map, defaultLayers, width > 0, cyclones, regionalSea, hasRegionalSea, allowParcel)
          ? parcelShell
          : scalarShell;
  const seaActive = map?.enabled === true && width > 0 && hasRegionalSea && regionalSea?.enabled !== false;
  const shell = expandCloudShellForRegionalSea(
    expandCloudShellForCyclones(base, cyclones),
    regionalSea,
    seaActive
  );
  if (seaActive && regionalSea?.cirrusEnabled !== false && shell.maximumHeight < 8000) {
    return Object.freeze({ minimumHeight: shell.minimumHeight, maximumHeight: 8000 });
  }
  return shell;
}

/** Pack admitted configuration; a missing map binds local weather and disables global projection. */
export function captureCloudGlobalMapParameters(
  map: CloudGlobalMapConfiguration | undefined,
  defaultLayers: boolean,
  width: number,
  density: CloudParameters,
  cyclones?: readonly CloudCycloneConfiguration[],
  regionalSea?: CloudRegionalSeaConfiguration,
  hasRegionalSea = false,
  allowParcel = true
): Float32Array<ArrayBuffer> {
  const p = density.packed;
  const shell = globalCloudShell(
    map,
    defaultLayers,
    width,
    density,
    cyclones,
    regionalSea,
    hasRegionalSea,
    allowParcel
  );
  // Convert LOD in 128³ shape texels to LOD in equatorial map texels.
  const mipBias = Math.log2(Math.max(width, 1) / (2 * Math.PI * p[75]! * 128 * p[52]!));
  return new Float32Array([
    map?.enabled === true && width > 0 ? 1 : 0,
    channelIndex[map?.channel ?? 'luminance'],
    (map?.longitudeOffsetDegrees ?? 0) / 360,
    map?.threshold ?? 0,
    map?.contrast ?? 1,
    Math.sin(((map?.polarFadeStartDegrees ?? 90) * Math.PI) / 180),
    map?.polarFadeStrength ?? 0,
    map?.detailBreakup ?? 1,
    map?.reliefShadowStrength ?? 1,
    map?.surfaceShadowStrength ?? 0.65,
    shell === parcelShell ? 2 : Number(defaultLayers),
    CLOUD_GLOBAL_LOCAL_SHADOW_MAX_HEIGHT,
    ...(defaultLayers ? lower : p.slice(0, 4)),
    ...(defaultLayers ? upper : p.slice(4, 8)),
    p[63]!,
    mipBias,
    shell.minimumHeight,
    shell.maximumHeight,
    ...crownStretch[map?.crownProfile ?? 'original'],
    map?.densityScale ?? 1,
    map?.crownProfile === 'localLift' ? 0.70 : 0,
    Number(map?.localWeatherCoverage === true), 0,
  ]);
}
