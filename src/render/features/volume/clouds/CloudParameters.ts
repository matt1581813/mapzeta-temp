// CloudLayer/CloudLayers/uniform packing adapted from three-geospatial
// 55e36d6f5649c3d110300ec28d5824f8e72a2a78. MIT,Copyright(c)2024 Shota Matsuda.
import { defaultCloudLayers } from '../../../../shared/volume/Clouds.js';
import type { CloudLayerOptions } from '../../../../shared/volume/Clouds.js';
export type { CloudLayerOptions } from '../../../../shared/volume/Clouds.js';
/** Scene preparation inputs; bottomRadius is derived privately from accepted atmosphere. */
export interface CloudParameterOptions {
  readonly layers?: readonly CloudLayerOptions[];
  readonly coverage?: number;
  readonly shapeDetail?: boolean;
  readonly turbulence?: boolean;
  readonly shadow?: boolean;
  readonly bottomRadius?: number;
}
/** Detached four-layer ABI:24 vec4 rows;the immutable number array is uploaded only on a real replacement. */
export interface CloudParameters {
  readonly packed: readonly number[];
  readonly channels: readonly number[];
  readonly minimumHeight: number;
  readonly maximumHeight: number;
}
/** Fixed uniform ABI,24 vec4<f32> rows (384 bytes),same order in cloudSampling.wgsl.
 * Rows0..11 use RGBA layer lanes:
 * 0 altitude[m]=[750,1000,7500,0];1 top[m]=[1400,2200,8000,0].
 * 2 densityScale=[.2,.2,.003,.2];3 shapeAmount=[1,1,.4,1];4 detailAmount=[1,1,0,1].
 * 5 weatherExponent=[1,1,1,1];6 shapeBias=[.35,.35,.35,.35];7 filterWidth=[.6,.6,.5,.6].
 * 8 profile expTerm=0;9 exponent=0;10 linearTerm=.75;11 constantTerm=.25.
 * 12 weather repeat.xy=[100,100],offset.zw=[0,0] (dimensionless spherical UV).
 * 13 shape repeat.xyz=.0003[m^-1],scattering.w=1;14 shape offset.xyz=0,absorption.w=0.
 * 15 detail repeat.xyz=.006[m^-1],coverage.w=.3;16 detail offset.xyz=0,turbulence displacement.w=350[m].
 * 17 turbulence repeat.xy=[20,20],minimum secondary step.z=100[m],step growth.w=2.
 * 18 active minimum.x=750[m],maximum.y=8000[m],shadow top.z=2200[m],planet radius.w=6360000[m].
 * 19 gap starts.xyz=[0,2200,0][m],w=0;20 gap ends.xyz=[750,7500,0][m],w=0.
 * 21 shadow layer mask=[1,1,0,0];22 detail.x=1,turbulence.y=1,shadow-weather.z=0,reserved.w=0.
 * 23 channel indices=[0,1,2,3] for rgba;indices are represented exactly as f32 and cast to u32 in WGSL.
 * Uniform semantics come from the upstream bags;this explicit native packing is MapZeta-owned.
 */
const base = {
  altitude: 0,
  height: 0,
  densityScale: 0.2,
  shapeAmount: 1,
  shapeDetailAmount: 1,
  weatherExponent: 1,
  shapeAlteringBias: 0.35,
  coverageFilterWidth: 0.6,
  shadow: false,
};
const defaults = defaultCloudLayers;
/** Capture external options once and pack the exact original fixed-layer/uniform semantics.
 * @param input Partial layer/quality/coverage values;omitted layers use CloudLayers.DEFAULT.
 * @returns Detached immutable24-vec4 layout and4 channel indices.
 * @throws TypeError For nonfinite numerical inputs,invalid channel/count/coverage or flags at this receiving boundary.
 */
export function captureCloudParameters(input: CloudParameterOptions = {}): CloudParameters {
  const coverage = input.coverage ?? 0.3;
  const bottom = input.bottomRadius ?? 6360000;
  if (!Number.isFinite(coverage) || coverage < 0 || coverage > 1 || !Number.isFinite(bottom) || bottom <= 0) {
    throw new TypeError('Cloud coverage/radius is invalid.');
  }
  if (input.layers !== undefined && (!Array.isArray(input.layers) || input.layers.length > 4)) {
    throw new TypeError('Clouds have at most four layers.');
  }
  for (const flag of [input.shapeDetail, input.turbulence, input.shadow]) {
    if (flag !== undefined && typeof flag !== 'boolean') {
      throw new TypeError('Cloud quality flags must be boolean.');
    }
  }
  const layers = [];
  const channels: number[] = [];
  const packed = new Array<number>(92).fill(0);
  const events: { value: number; flag: number }[] = [];
  for (let i = 0; i < 4; i++) {
    const supplied = input.layers === undefined ? defaults[i] : input.layers[i];
    const layer = {
      ...base,
      ...supplied,
      densityProfile: {
        expTerm: 0,
        exponent: 0,
        linearTerm: 0.75,
        constantTerm: 0.25,
        ...supplied?.densityProfile,
      },
    };
    const channel = supplied?.channel ?? 'r';
    const index = 'rgba'.indexOf(channel);
    if (index < 0 || channel.length !== 1) {
      throw new TypeError('Cloud channel must be r/g/b/a.');
    }
    channels.push(index);
    const fields = [
      layer.altitude,
      layer.altitude + layer.height,
      layer.densityScale,
      layer.shapeAmount,
      layer.shapeDetailAmount,
      layer.weatherExponent,
      layer.shapeAlteringBias,
      layer.coverageFilterWidth,
      layer.densityProfile.expTerm,
      layer.densityProfile.exponent,
      layer.densityProfile.linearTerm,
      layer.densityProfile.constantTerm,
    ];
    for (let row = 0; row < fields.length; row++) {
      const value = fields[row]!;
      if (!Number.isFinite(value)) {
        throw new TypeError('Cloud numerical parameters must be finite.');
      }
      packed[row * 4 + i] = value;
    }
    if (layer.height < 0 || layer.densityScale < 0 || typeof layer.shadow !== 'boolean') {
      throw new TypeError('Cloud layer height,density or shadow flag is invalid.');
    }
    events.push({ value: layer.altitude, flag: 0 }, { value: layer.altitude + layer.height, flag: 1 });
    layers.push(layer);
    packed[84 + i] = layer.shadow ? 1 : 0;
  }
  // Equal endpoints must sort starts before ends,matching original interval union.
  events.sort(_compareEvents);
  let balance = 0;
  let gap = 0;
  for (let i = 0; i < events.length; i++) {
    const entry = events[i]!;
    if (balance === 0 && i > 0) {
      packed[76 + gap] = events[i - 1]!.value;
      packed[80 + gap] = entry.value;
      gap++;
    }
    balance += entry.flag === 0 ? 1 : -1;
  }
  let min = Infinity;
  let max = 0;
  let shadowTop = 0;
  for (const layer of layers) {
    if (layer.height > 0) {
      min = Math.min(min, layer.altitude);
      max = Math.max(max, layer.altitude + layer.height);
      if (layer.shadow) {
        shadowTop = Math.max(shadowTop, layer.altitude + layer.height);
      }
    }
  }
  if (min === Infinity) {
    min = 0;
  }
  packed.splice(
    48,
    28,
    100,
    100,
    0,
    0,
    0.0003,
    0.0003,
    0.0003,
    1,
    0,
    0,
    0,
    0,
    0.006,
    0.006,
    0.006,
    coverage,
    0,
    0,
    0,
    350,
    20,
    20,
    100,
    2,
    min,
    max,
    shadowTop,
    bottom
  );
  packed[88] = input.shapeDetail === false ? 0 : 1;
  packed[89] = input.turbulence === false ? 0 : 1;
  packed[90] = input.shadow === true ? 1 : 0;
  packed.push(...channels);
  return Object.freeze({
    packed: Object.freeze(packed),
    channels: Object.freeze(channels),
    minimumHeight: min,
    maximumHeight: max,
  });
}
/**
 * @private
 * @param a Interval endpoint.
 * @param b Interval endpoint.
 * @returns Original stable start/end ordering.
 * @throws No explicit errors.
 */
function _compareEvents(a: { value: number; flag: number }, b: { value: number; flag: number }): number {
  return a.value !== b.value ? a.value - b.value : a.flag - b.flag;
}
