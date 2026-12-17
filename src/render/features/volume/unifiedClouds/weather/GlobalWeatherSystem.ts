import { posFract64, setVec4 } from '../core/CloudFrameStatePacker.js';
import { CloudWeatherTextureHelper, type UnifiedCloudWeatherSource } from './CloudWeatherTextureHelper.js';

/** Optional high-resolution nested regional weather domain composited into slices 2/3 of `ucGlobalCloudTex`. */
export interface UnifiedCloudRegionOverlay {
  readonly boundsDeg: readonly [number, number, number, number];
  readonly featherDeg: number;
  readonly layer0: UnifiedCloudWeatherSource;
  readonly layer1?: UnifiedCloudWeatherSource | undefined;
  /** Optional upper altitude (metres) where regional visibility smoothly fades from 0 -> 1 as camera descends. */
  readonly maxAltitudeMetres?: number | undefined;
  /** Preserve existing fade progress when replacing the same resident region during multi-timestep hot-switching. */
  readonly preserveFade?: boolean | undefined;
}

/**
 * First-class global synoptic cyclone / typhoon overlay parameters.
 * Operates in true planetary spherical coordinates (lon/lat + physical radii in km) and feeds the single
 * authoritative global weather field sampled simultaneously by:
 *   1. Orbital dual-altitude planet cloud shells (12,500 km -> 14 km),
 *   2. Mid/high curved cloud shells (CM/CH eye clearing & upper-level outflow),
 *   3. Local 3D volumetric boundary-layer clouds (deep convective eyewall, rainbands & pannus).
 */
export interface GlobalSynopticCycloneConfig {
  readonly enabled?: boolean;
  /** Storm center longitude in degrees [-180, 180]. */
  readonly longitudeDeg: number;
  /** Storm center latitude in degrees [-75, 75]. */
  readonly latitudeDeg: number;
  /** Clear subsidence eye radius in kilometres (typically 18..55 km). */
  readonly eyeRadiusKm?: number;
  /** Peak convective eyewall ring width in kilometres (typically 28..65 km). */
  readonly eyewallWidthKm?: number;
  /** Outer rainband envelope radius in kilometres (typically 380..720 km; cirrus outflow extends to ~1.45x). */
  readonly outerRadiusKm?: number;
  /** Storm strength in [0, 1] (0.35 = tropical storm, 0.75 = Cat-3 typhoon, 0.95 = super typhoon). */
  readonly intensity?: number;
  /** Number of dominant logarithmic spiral rainband arms (2..5, default 3). */
  readonly spiralArms?: number;
  /** Logarithmic spiral winding tightness (1.4..3.8, default 2.45). */
  readonly spiralTightness?: number;
  /** Upper-tropospheric anticyclonic cirrus outflow strength (0..1.5, default 1.0). */
  readonly outflowScale?: number;
  /** Blend factor [0..1] for preserving ambient global GFS/circulation clouds outside the eye (default 1.0). */
  readonly ambientBlend?: number;
  /** Initial spiral phase angle in radians (default 0). */
  readonly phaseRad?: number;
  /** Optional rotational phase evolution rate in degrees per wall-clock second for live forecast playback. */
  readonly spinDegPerSecond?: number;
  /** Coriolis rotation sign override ('auto' derives CCW in NH, CW in SH from latitudeDeg). */
  readonly hemisphere?: 'auto' | 'north' | 'south';
}

export interface GlobalWeatherSystemHooks {
  readonly trackTexture: (desc: GPUTextureDescriptor) => GPUTexture;
  readonly releaseTexture: (tex: GPUTexture | undefined) => void;
  readonly clearMaterialPairGroups: () => void;
  readonly invalidateTemporalHistory: () => void;
  readonly resetRegionFadeProgress: () => void;
}

const PANNUS_GLOBAL_GRID_W = 360;
const PANNUS_GLOBAL_GRID_H = 180;
const PANNUS_REGION_GRID_W = 64;
const PANNUS_REGION_GRID_H = 64;
const PANNUS_RAIN_BYTE_MIN = 22;
const PANNUS_LWP_BYTE_MIN = 118;
const DEG_TO_RAD = Math.PI / 180;

function buildPannusCoarseMask(
  source: UnifiedCloudWeatherSource | undefined,
  gridW: number,
  gridH: number
): Uint8Array | null | undefined {
  if (source === undefined || source.width < 2 || source.height < 2) {
    return undefined;
  }
  if (!('data' in source)) {
    return null;
  }
  const { width, height, data } = source;
  const mask = new Uint8Array(gridW * gridH);
  const invH = gridH / height;
  const invW = gridW / width;
  for (let y = 0; y < height; y++) {
    const gy = Math.min(gridH - 1, Math.floor(y * invH));
    const maskRow = gy * gridW;
    const rowBase = y * width * 4;
    for (let x = 0; x < width; x++) {
      const idx = rowBase + x * 4;
      if (data[idx]! > PANNUS_RAIN_BYTE_MIN || data[idx + 1]! > PANNUS_LWP_BYTE_MIN) {
        const gx = Math.min(gridW - 1, Math.floor(x * invW));
        mask[maskRow + gx] = 1;
      }
    }
  }
  return mask;
}

/**
 * First-class Global Synoptic Weather System managing:
 *   - 2:1 equirectangular Layer 0 (CL/CM/CH/conv) & Layer 1 (precip/LWP/windU/windV) GPU texture arrays
 *   - High-resolution nested regional domains (e.g. 2.5 km HRRR) in array slices 2/3 with smooth fade & VRAM compaction
 *   - Analytical/forecast spherical synoptic cyclone/typhoon state & live rotational evolution
 *   - O(1) conservative spatial pannus/storm occupancy queries
 */
export class GlobalWeatherSystem {
  private readonly _device: GPUDevice;
  private readonly _bottomRadiusMetres: number;
  private readonly _hooks: GlobalWeatherSystemHooks;
  private _weatherTextures!: CloudWeatherTextureHelper;
  private _clampSampler!: GPUSampler;
  private _equirectSampler!: GPUSampler;

  private _globalCloudTex!: GPUTexture;
  private _globalCloudView!: GPUTextureView;
  private _hasGlobalCloudMap = false;
  private _hasGlobalWeatherLayer1 = false;
  private _globalBaseWidth = 1;
  private _globalBaseHeight = 1;
  private _globalRegionBounds: [number, number, number, number] = [0, 0, 0, 0];
  private _globalRegionMeta: [number, number, number, number] = [0, 0, 0, 0];
  private _regionMaxAltMetres = 2_800_000;
  private _globalPannusMask: Uint8Array | null | undefined;
  private _regionPannusMask: Uint8Array | null | undefined;
  private _regionPannusBoundsDeg: readonly [number, number, number, number] | undefined;

  private _cyclone: GlobalSynopticCycloneConfig | undefined;
  private _cycloneStartTimestampMs: number | undefined;
  private _destroyed = false;

  constructor(device: GPUDevice, bottomRadiusMetres: number, hooks: GlobalWeatherSystemHooks) {
    this._device = device;
    this._bottomRadiusMetres = bottomRadiusMetres;
    this._hooks = hooks;
  }

  configureSamplers(
    weatherTextures: CloudWeatherTextureHelper,
    clampSampler: GPUSampler,
    equirectSampler: GPUSampler
  ): void {
    this._weatherTextures = weatherTextures;
    this._clampSampler = clampSampler;
    this._equirectSampler = equirectSampler;
  }

  get globalCloudView(): GPUTextureView {
    return this._globalCloudView;
  }

  get hasGlobalCloudMap(): boolean {
    return this._hasGlobalCloudMap;
  }

  get hasGlobalWeatherLayer1(): boolean {
    return this._hasGlobalWeatherLayer1;
  }

  get hasGlobalWeatherRegion(): boolean {
    return this._globalRegionMeta[0] > 0.5;
  }

  get hasActiveCyclone(): boolean {
    return (
      this._cyclone !== undefined &&
      this._cyclone.enabled !== false &&
      (this._cyclone.intensity ?? 0.9) > 0.001
    );
  }

  get globalRegionBounds(): readonly [number, number, number, number] {
    return this._globalRegionBounds;
  }

  get globalRegionMeta(): readonly [number, number, number, number] {
    return this._globalRegionMeta;
  }

  get regionMaxAltMetres(): number {
    return this._regionMaxAltMetres;
  }

  getSynopticCyclone(): GlobalSynopticCycloneConfig | undefined {
    return this._cyclone ? { ...this._cyclone } : undefined;
  }

  /**
   * Configure or clear an active spherical synoptic cyclone / typhoon overlay.
   * Integrates identically into orbital planet clouds, mid/high shells, and local 3D volumetric decks.
   */
  setSynopticCyclone(config: GlobalSynopticCycloneConfig | undefined): void {
    if (this._destroyed) {
      return;
    }
    if (config === undefined || config.enabled === false) {
      if (this._cyclone !== undefined) {
        this._cyclone = undefined;
        this._cycloneStartTimestampMs = undefined;
        this._hooks.invalidateTemporalHistory();
      }
      return;
    }
    this._cyclone = { ...config, enabled: true };
    this._cycloneStartTimestampMs = undefined;
    this._hooks.invalidateTemporalHistory();
  }

  /** Upload initial global maps (or fallback 1x1x2 clear array) during renderer initialization. */
  initializeFromAssets(
    globalCloudMap: UnifiedCloudWeatherSource | undefined,
    globalWeatherLayer1: UnifiedCloudWeatherSource | undefined
  ): void {
    if (globalCloudMap && globalCloudMap.width > 1 && globalCloudMap.height > 1) {
      const uploaded = this._weatherTextures.uploadGlobalCloudArray(
        globalCloudMap,
        globalWeatherLayer1,
        'ucGlobalCloud'
      );
      this._globalCloudTex = uploaded.tex;
      this._hasGlobalCloudMap = true;
      this._hasGlobalWeatherLayer1 = uploaded.hasLayer1;
      this._globalPannusMask = uploaded.hasLayer1
        ? buildPannusCoarseMask(globalWeatherLayer1, PANNUS_GLOBAL_GRID_W, PANNUS_GLOBAL_GRID_H)
        : undefined;
      this._globalBaseWidth = uploaded.tex.width;
      this._globalBaseHeight = uploaded.tex.height;
    } else {
      this._globalCloudTex = this._weatherTextures.uploadGlobalCloudFallback('ucGlobalCloudFallback');
      this._hasGlobalCloudMap = false;
      this._hasGlobalWeatherLayer1 = false;
      this._globalPannusMask = undefined;
      this._globalBaseWidth = 1;
      this._globalBaseHeight = 1;
    }

    if (this._hasGlobalCloudMap) {
      this._weatherTextures.generateMipmaps(
        [this._globalCloudTex],
        this._equirectSampler,
        this._hasGlobalWeatherLayer1 ? 2 : 1
      );
    }
    this._globalCloudView = this._globalCloudTex.createView({
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: 2,
    });
  }

  /** Upload or hot-swap a 2:1 equirectangular non-premultiplied RGBA8 global weather state pair (Layer 0 + optional Layer 1). */
  registerGlobalCloudMap(layer0: UnifiedCloudWeatherSource, layer1?: UnifiedCloudWeatherSource): void {
    if (this._destroyed || layer0.width <= 1 || layer0.height <= 1) {
      return;
    }
    const { tex, hasLayer1 } = this._weatherTextures.uploadGlobalCloudArray(layer0, layer1, 'ucGlobalCloud');
    this._weatherTextures.generateMipmaps([tex], this._equirectSampler, hasLayer1 ? 2 : 1);
    const prev = this._globalCloudTex;
    this._globalCloudTex = tex;
    this._globalCloudView = tex.createView({ dimension: '2d-array', baseArrayLayer: 0, arrayLayerCount: 2 });
    this._hasGlobalCloudMap = true;
    this._hasGlobalWeatherLayer1 = hasLayer1;
    this._globalPannusMask = hasLayer1
      ? buildPannusCoarseMask(layer1, PANNUS_GLOBAL_GRID_W, PANNUS_GLOBAL_GRID_H)
      : undefined;
    this._regionPannusMask = undefined;
    this._regionPannusBoundsDeg = undefined;
    this._globalBaseWidth = tex.width;
    this._globalBaseHeight = tex.height;
    this._globalRegionMeta[0] = 0;
    this._globalRegionMeta[1] = 0;
    this._hooks.clearMaterialPairGroups();
    if (prev) {
      this._hooks.releaseTexture(prev);
    }
    this._hooks.invalidateTemporalHistory();
  }

  /**
   * Mount or release a high-resolution nested regional weather overlay in slices 2/3 of `ucGlobalCloudTex`
   * without adding shader texture bindings. Existing global slices (0/1) move GPU-to-GPU across all mip levels.
   * Passing `undefined` compacts the backing array back to 2 layers immediately to free VRAM.
   */
  setGlobalWeatherRegion(region: UnifiedCloudRegionOverlay | undefined): void {
    if (this._destroyed || !this._hasGlobalCloudMap) {
      return;
    }
    const prev = this._globalCloudTex;
    const baseW = Math.max(2, this._globalBaseWidth);
    const baseH = Math.max(2, this._globalBaseHeight);
    const copyGlobalLayers = this._hasGlobalWeatherLayer1 ? 2 : 1;

    if (region === undefined) {
      this._globalRegionMeta[0] = 0;
      this._globalRegionMeta[1] = 0;
      this._hooks.resetRegionFadeProgress();
      this._regionPannusMask = undefined;
      this._regionPannusBoundsDeg = undefined;
      if (prev.depthOrArrayLayers <= 2 && prev.width === baseW && prev.height === baseH) {
        return;
      }
      const compactMips = 1 + Math.floor(Math.log2(Math.max(baseW, baseH)));
      const compact = this._hooks.trackTexture({
        label: 'ucGlobalCloud',
        size: [baseW, baseH, 2],
        format: 'rgba8unorm',
        mipLevelCount: compactMips,
        usage:
          GPUTextureUsage.COPY_SRC |
          GPUTextureUsage.COPY_DST |
          GPUTextureUsage.TEXTURE_BINDING |
          GPUTextureUsage.RENDER_ATTACHMENT,
      });
      const enc = this._device.createCommandEncoder({ label: 'ucGlobalRegionCompact' });
      this._weatherTextures.transferGlobalSlices(enc, prev, compact, copyGlobalLayers);
      this._device.queue.submit([enc.finish()]);
      this._globalCloudTex = compact;
      this._globalCloudView = compact.createView({
        dimension: '2d-array',
        baseArrayLayer: 0,
        arrayLayerCount: 2,
      });
      this._hooks.clearMaterialPairGroups();
      this._hooks.releaseTexture(prev);
      this._hooks.invalidateTemporalHistory();
      return;
    }

    const [westDeg, southDeg, eastDeg, northDeg] = region.boundsDeg;
    if (westDeg >= eastDeg || southDeg >= northDeg) {
      throw new RangeError('Unified cloud region boundsDeg must satisfy west < east and south < north.');
    }
    if (region.layer0.width < 2 || region.layer0.height < 2) {
      throw new RangeError('Unified cloud region layer0 source must be at least 2x2.');
    }
    const hasRegionL1 = region.layer1 !== undefined && region.layer1.width >= 2 && region.layer1.height >= 2;
    const totalLayers = hasRegionL1 ? 4 : 3;
    const nextW = Math.min(4096, Math.max(baseW, region.layer0.width));
    const nextH = Math.min(2048, Math.max(baseH, region.layer0.height));
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(nextW, nextH)));
    const next = this._hooks.trackTexture({
      label: 'ucGlobalCloudWithRegion',
      size: [nextW, nextH, totalLayers],
      format: 'rgba8unorm',
      mipLevelCount,
      usage:
        GPUTextureUsage.COPY_SRC |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    const staging0 = this._weatherTextures.uploadStagingWeather2D(region.layer0, 'ucRegionL0Stage');
    const staging1 = hasRegionL1
      ? this._weatherTextures.uploadStagingWeather2D(region.layer1!, 'ucRegionL1Stage')
      : undefined;
    try {
      const enc = this._device.createCommandEncoder({ label: 'ucGlobalRegionMount' });
      this._weatherTextures.transferGlobalSlices(enc, prev, next, copyGlobalLayers);
      this._weatherTextures.blitIntoArraySlice(
        enc,
        staging0.createView(),
        next,
        2,
        this._clampSampler,
        0,
        true
      );
      this._weatherTextures.encodeSliceMips(enc, next, 2, this._clampSampler);
      if (staging1 !== undefined) {
        this._weatherTextures.blitIntoArraySlice(
          enc,
          staging1.createView(),
          next,
          3,
          this._clampSampler,
          0,
          true
        );
        this._weatherTextures.encodeSliceMips(enc, next, 3, this._clampSampler);
      }
      this._device.queue.submit([enc.finish()]);
    } finally {
      staging0.destroy();
      staging1?.destroy();
    }

    const lonSpanDeg = eastDeg - westDeg;
    const latSpanDeg = northDeg - southDeg;
    const featherDeg = Math.max(0, region.featherDeg);
    this._globalRegionBounds = [
      westDeg * DEG_TO_RAD,
      southDeg * DEG_TO_RAD,
      1 / (lonSpanDeg * DEG_TO_RAD),
      1 / (latSpanDeg * DEG_TO_RAD),
    ];
    const wasMounted = this._globalRegionMeta[0] > 0.5;
    this._globalRegionMeta = [
      1,
      hasRegionL1 ? 1 : 0,
      Math.min(0.49, featherDeg / lonSpanDeg),
      Math.min(0.49, featherDeg / latSpanDeg),
    ];
    this._regionMaxAltMetres =
      region.maxAltitudeMetres !== undefined && region.maxAltitudeMetres > 0
        ? region.maxAltitudeMetres
        : 2_800_000;
    if (!region.preserveFade || !wasMounted) {
      this._hooks.resetRegionFadeProgress();
    }
    this._regionPannusMask = hasRegionL1
      ? buildPannusCoarseMask(region.layer1, PANNUS_REGION_GRID_W, PANNUS_REGION_GRID_H)
      : undefined;
    this._regionPannusBoundsDeg = hasRegionL1 ? [westDeg, southDeg, eastDeg, northDeg] : undefined;
    this._globalCloudTex = next;
    this._globalCloudView = next.createView({
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: totalLayers,
    });
    this._hooks.clearMaterialPairGroups();
    this._hooks.releaseTexture(prev);
    if (wasMounted && region.preserveFade) {
      this._hooks.invalidateTemporalHistory();
    }
  }

  /**
   * Pack the 4 synoptic cyclone vec4fs (`synopticA..D`, 16 floats) directly into the uniform staging buffer.
   * Uses Float64 trigonometry for the storm center unit normal and accounts for global longitude offset.
   */
  packSynopticUniforms(
    dst: Float32Array,
    offset: number,
    timestampMs: number,
    lonOffsetRad: number,
    globalEnabled: boolean
  ): void {
    const cyc = this._cyclone;
    if (!globalEnabled || cyc === undefined || cyc.enabled === false) {
      setVec4(dst, offset, 0, 0, 0, 0);
      setVec4(dst, offset + 4, 0, 1, 0, 0);
      setVec4(dst, offset + 8, 3, 2.45, 0, 1);
      setVec4(dst, offset + 12, 0, 0, 1, 0);
      return;
    }
    const intensity = Math.max(0, Math.min(1, cyc.intensity ?? 0.92));
    if (intensity <= 0.001) {
      setVec4(dst, offset, 0, 0, 0, 0);
      setVec4(dst, offset + 4, 0, 1, 0, 0);
      setVec4(dst, offset + 8, 3, 2.45, 0, 1);
      setVec4(dst, offset + 12, 0, 0, 1, 0);
      return;
    }

    if (this._cycloneStartTimestampMs === undefined) {
      this._cycloneStartTimestampMs = timestampMs;
    }
    const elapsedSec = Math.max(0, (timestampMs - this._cycloneStartTimestampMs) * 0.001);
    const spinRateRad = (cyc.spinDegPerSecond ?? 0.6) * DEG_TO_RAD;
    const phaseRad = (cyc.phaseRad ?? 0) + elapsedSec * spinRateRad;

    // Storm center in mapped sphere coordinates (subtract lonOffsetRad so world-locked cyclone matches globe rotation).
    const centerLonRad = cyc.longitudeDeg * DEG_TO_RAD - lonOffsetRad;
    const centerLatRad = Math.max(-75, Math.min(75, cyc.latitudeDeg)) * DEG_TO_RAD;
    const cosLat = Math.cos(centerLatRad);
    const cx = cosLat * Math.cos(centerLonRad);
    const cy = cosLat * Math.sin(centerLonRad);
    const cz = Math.sin(centerLatRad);

    const invR = 1 / Math.max(1e5, this._bottomRadiusMetres);
    const eyeRadiusRad = Math.max(8, cyc.eyeRadiusKm ?? 32) * 1000 * invR;
    const eyewallWidthRad = Math.max(12, cyc.eyewallWidthKm ?? 44) * 1000 * invR;
    const outerRadiusRad = Math.max(120, cyc.outerRadiusKm ?? 520) * 1000 * invR;
    const spinSign =
      cyc.hemisphere === 'north' ? 1 : cyc.hemisphere === 'south' ? -1 : cyc.latitudeDeg < 0 ? -1 : 1;
    const arms = Math.max(2, Math.min(5, cyc.spiralArms ?? 3));
    const tightness = Math.max(0.8, Math.min(4.5, cyc.spiralTightness ?? 2.45));
    const outflowScale = Math.max(0, Math.min(1.6, cyc.outflowScale ?? 1.0));
    const ambientBlend = Math.max(0, Math.min(1, cyc.ambientBlend ?? 1.0));

    setVec4(dst, offset, centerLonRad, centerLatRad, eyeRadiusRad, outerRadiusRad);
    setVec4(dst, offset + 4, intensity, spinSign, phaseRad, eyewallWidthRad);
    setVec4(dst, offset + 8, arms, tightness, outflowScale, ambientBlend);
    setVec4(dst, offset + 12, cx, cy, cz, 1);
  }

  /**
   * O(1) conservative spatial query checking whether any Layer 1 cell or active synoptic cyclone rainband
   * within ~72 km of the observer could trigger evaporative sub-cloud pannus.
   */
  hasLocalPannusNear(rawLonRad: number, obsLatRad: number): boolean {
    if (this.hasActiveCyclone && this._cyclone !== undefined) {
      const cyc = this._cyclone;
      const cLat = cyc.latitudeDeg * DEG_TO_RAD;
      const cLon = cyc.longitudeDeg * DEG_TO_RAD;
      const dLat = obsLatRad - cLat;
      const dLon = rawLonRad - cLon;
      const sinDLat = Math.sin(dLat * 0.5);
      const sinDLon = Math.sin(dLon * 0.5);
      const h = sinDLat * sinDLat + Math.cos(obsLatRad) * Math.cos(cLat) * sinDLon * sinDLon;
      const distKm = 2 * Math.asin(Math.min(1, Math.sqrt(h))) * (this._bottomRadiusMetres * 0.001);
      const outerKm = Math.max(120, cyc.outerRadiusKm ?? 520);
      if (distKm <= outerKm * 1.15 + 75) {
        return true;
      }
    }

    const radToDeg = 180 / Math.PI;
    const latDeg = obsLatRad * radToDeg;
    const uNorm = posFract64(rawLonRad / (2 * Math.PI) + 0.5);
    const lonDeg = (uNorm - 0.5) * 360;
    const dLatDeg = 0.65;
    const dLonDeg = Math.min(180, dLatDeg / Math.max(0.08, Math.cos(obsLatRad)));

    if (this._hasGlobalWeatherLayer1) {
      const gMask = this._globalPannusMask;
      if (gMask === null) {
        return true;
      }
      if (gMask !== undefined) {
        const vMin = Math.max(0, 0.5 - (latDeg + dLatDeg) / 180);
        const vMax = Math.min(1, 0.5 - (latDeg - dLatDeg) / 180);
        const gy0 = Math.max(0, Math.floor(vMin * PANNUS_GLOBAL_GRID_H) - 1);
        const gy1 = Math.min(PANNUS_GLOBAL_GRID_H - 1, Math.floor(vMax * PANNUS_GLOBAL_GRID_H) + 1);
        const halfLonCells = Math.ceil((dLonDeg / 360) * PANNUS_GLOBAL_GRID_W) + 1;
        const centerGx = Math.floor(uNorm * PANNUS_GLOBAL_GRID_W);
        const spanX = Math.min(PANNUS_GLOBAL_GRID_W, halfLonCells * 2 + 1);
        for (let gy = gy0; gy <= gy1; gy++) {
          const row = gy * PANNUS_GLOBAL_GRID_W;
          for (let dx = -halfLonCells; dx < -halfLonCells + spanX; dx++) {
            const gx =
              (((centerGx + dx) % PANNUS_GLOBAL_GRID_W) + PANNUS_GLOBAL_GRID_W) % PANNUS_GLOBAL_GRID_W;
            if (gMask[row + gx] !== 0) {
              return true;
            }
          }
        }
      }
    }

    if (this._globalRegionMeta[0] > 0.5 && this._globalRegionMeta[1] > 0.5 && this._regionPannusBoundsDeg) {
      const [westDeg, southDeg, eastDeg, northDeg] = this._regionPannusBoundsDeg;
      if (
        lonDeg + dLonDeg >= westDeg &&
        lonDeg - dLonDeg <= eastDeg &&
        latDeg + dLatDeg >= southDeg &&
        latDeg - dLatDeg <= northDeg
      ) {
        const rMask = this._regionPannusMask;
        if (rMask === null) {
          return true;
        }
        if (rMask !== undefined) {
          const invLon = 1 / Math.max(1e-6, eastDeg - westDeg);
          const invLat = 1 / Math.max(1e-6, northDeg - southDeg);
          const ru0 = Math.max(0, (lonDeg - dLonDeg - westDeg) * invLon);
          const ru1 = Math.min(1, (lonDeg + dLonDeg - westDeg) * invLon);
          const rv0 = Math.max(0, 1 - (latDeg + dLatDeg - southDeg) * invLat);
          const rv1 = Math.min(1, 1 - (latDeg - dLatDeg - southDeg) * invLat);
          const gx0 = Math.max(0, Math.floor(ru0 * PANNUS_REGION_GRID_W) - 1);
          const gx1 = Math.min(PANNUS_REGION_GRID_W - 1, Math.floor(ru1 * PANNUS_REGION_GRID_W) + 1);
          const gy0 = Math.max(0, Math.floor(rv0 * PANNUS_REGION_GRID_H) - 1);
          const gy1 = Math.min(PANNUS_REGION_GRID_H - 1, Math.floor(rv1 * PANNUS_REGION_GRID_H) + 1);
          for (let gy = gy0; gy <= gy1; gy++) {
            const row = gy * PANNUS_REGION_GRID_W;
            for (let gx = gx0; gx <= gx1; gx++) {
              if (rMask[row + gx] !== 0) {
                return true;
              }
            }
          }
        }
      }
    }

    return false;
  }

  destroy(): void {
    this._destroyed = true;
    this._cyclone = undefined;
    this._cycloneStartTimestampMs = undefined;
    this._globalPannusMask = undefined;
    this._regionPannusMask = undefined;
    this._regionPannusBoundsDeg = undefined;
  }
}
