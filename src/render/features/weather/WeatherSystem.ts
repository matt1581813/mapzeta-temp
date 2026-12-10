import {
  disabledWeather,
  disabledWeatherSnapshot,
  validateWeatherHeights,
  type WeatherConfiguration,
} from '../../../shared/weather/WeatherConfiguration.js';
import {
  weatherPresets,
  resolveWeatherMaterial,
  type WeatherMaterial,
} from '../../../shared/weather/WeatherPresets.js';
import {
  blendWeather,
  evaluateWeatherAt,
  prepareWeatherZones,
  type WeatherZone,
} from '../../../shared/weather/WeatherZoneMath.js';
import type {
  WeatherTransitionOptions,
  WeatherSnapshot,
  WeatherZoneOptions,
} from '../../../shared/weather/WeatherTypes.js';
import type { WeatherOperation } from '../../../shared/protocol/WeatherProtocol.js';

import { LightningDirector } from './LightningDirector.js';
import type { Cartesian3, Ellipsoid } from '@cesium/core';
import type {
  LightningStrikeRequest,
  WeatherLightningEventDetail,
} from '../../../shared/weather/WeatherTypes.js';
import { advectWeatherZone, greatCircleDistance } from '../../../shared/weather/WeatherZoneMath.js';
type Mutation = Exclude<WeatherOperation, { type: 'queryWeatherAt' | 'triggerLightning' }>;
export class WeatherSystem {
  readonly lightning: LightningDirector;
  constructor(
    ellipsoid?: Ellipsoid,
    private readonly _onLightning?: (detail: WeatherLightningEventDetail) => void
  ) {
    this.lightning = new LightningDirector(ellipsoid);
  }
  triggerLightning(
    request: LightningStrikeRequest,
    camera: Readonly<Cartesian3>
  ): WeatherLightningEventDetail {
    let material = this.material;
    for (const z of this.zones) {
      advectWeatherZone(z.options, this.elapsedSeconds - z.originSeconds, z.center);
      if (
        greatCircleDistance(request.longitudeDegrees, request.latitudeDegrees, z.center[0]!, z.center[1]!) <=
        z.options.innerRadiusMetres
      ) {
        material = z.material;
      }
    }
    const receipt = this.lightning.trigger(request, this.elapsedSeconds, camera, material);
    this._onLightning?.(receipt);
    return receipt;
  }
  advanceLightning(camera: Readonly<Cartesian3>, lon: number, lat: number): void {
    const event = this.lightning.advance(this.elapsedSeconds, camera, lon, lat, this.material);
    if (event) {
      this._onLightning?.(event);
    }
  }
  configuration = disabledWeather;
  readonly material = resolveWeatherMaterial(weatherPresets.clear, {});
  zones: readonly WeatherZone[] = [];
  revision = 0;
  fieldRevision = 0;
  elapsedSeconds = 0;
  eastDisplacementMetres = 0;
  northDisplacementMetres = 0;
  transitionProgress = 1;
  blendWeight = 1;
  fromStyle = 0;
  toStyle = 0;
  atlasWeight = 1;
  private _startAtlasWeight = 0;
  private _bridgeEnd = 0;
  private _publishAtlas: (() => void) | undefined;
  surfaceWetness = 0;
  loading = false;
  assetError: unknown;
  private _from = { ...this.material };
  private _to = { ...this.material };
  private _activePreset = disabledWeather.preset;
  private _start = 0;
  private _duration = 0;
  private _easing: WeatherTransitionOptions['easing'] = 'smoothstep';
  private _clock: number | undefined;
  private _published: WeatherSnapshot = disabledWeatherSnapshot;
  private _publishedAt = -Infinity;
  private _publishedCamera = -1;
  private _movingZones = false;
  /** The command decoder owns scalar/shape admission. Here constraints depend on the current zone set and material. */
  requested(op: Mutation): WeatherConfiguration {
    const cur = this.configuration;
    let next: WeatherConfiguration;
    switch (op.type) {
      case 'configureWeather':
        return op.configuration as WeatherConfiguration;
      case 'setWeatherPreset':
      case 'transitionWeather': {
        const parameters = op.type === 'transitionWeather' ? op.target : op.overrides;
        const preset = op.type === 'transitionWeather' ? (op.target.preset ?? cur.preset) : op.preset;
        next = Object.freeze({
          ...(op.type === 'transitionWeather' && op.target.preset === undefined ? cur : {}),
          enabled: true,
          quality: cur.quality,
          zones: cur.zones,
          ...(cur.assetBaseUrl === undefined ? {} : { assetBaseUrl: cur.assetBaseUrl }),
          ...parameters,
          preset,
        });
        break;
      }
      case 'setWeatherQuality':
        return Object.freeze({ ...cur, quality: op.quality });
      case 'setWeatherZones':
        next = Object.freeze({ ...cur, zones: op.zones });
        break;
      case 'upsertWeatherZone': {
        const index = cur.zones.findIndex((z) => z.id === op.zone.id);
        if (index === -1 && cur.zones.length === 8) {
          throw new TypeError('Weather supports at most eight zones.');
        }
        const zones: WeatherZoneOptions[] = [...cur.zones];
        zones[index < 0 ? zones.length : index] = op.zone;
        next = Object.freeze({ ...cur, zones: Object.freeze(zones) });
        break;
      }
      case 'removeWeatherZone':
        next = Object.freeze({ ...cur, zones: Object.freeze(cur.zones.filter((z) => z.id !== op.id)) });
        break;
    }
    const base = resolveWeatherMaterial(weatherPresets[next.preset], next);
    validateWeatherHeights(next, weatherPresets[next.preset]);
    for (const z of next.zones) {
      validateWeatherHeights(z.overrides ?? {}, z.preset === undefined ? base : weatherPresets[z.preset]);
    }
    return next;
  }
  configure(
    next: WeatherConfiguration,
    transition?: WeatherTransitionOptions,
    keepTransition = false,
    loading = false
  ): void {
    const target = resolveWeatherMaterial(
      weatherPresets[next.enabled ? next.preset : 'clear'],
      next.enabled ? next : {}
    );
    this.loading = loading;
    this.assetError = undefined;
    if (!next.enabled) {
      this._clock = undefined;
    }
    this.configuration = next;
    this.revision++;
    if (!keepTransition) {
      const retained = this.retainedStyle(target.styleIndex);
      const mixed = this.atlasWeight > 0 && this.atlasWeight < 1 && this.fromStyle !== this.toStyle;
      const retainedWeight = retained === this.fromStyle ? 1 - this.atlasWeight : this.atlasWeight;
      this._bridgeEnd = 0;
      this._publishAtlas = undefined;
      if (mixed && target.styleIndex !== this.fromStyle && target.styleIndex !== this.toStyle) {
        this.fromStyle = retained === this.fromStyle ? this.toStyle : this.fromStyle;
        this.toStyle = retained;
        this.atlasWeight = retainedWeight;
        this._bridgeEnd = (1 - retainedWeight) / (2 - retainedWeight);
      } else {
        this.fromStyle = retained;
        this.toStyle = target.styleIndex;
        this.atlasWeight = mixed ? 1 - retainedWeight : 0;
      }
      this._startAtlasWeight = this.atlasWeight;
      Object.assign(this._from, this.material);
      this._to = target;
      this._duration = transition?.durationSeconds ?? 0;
      this._easing = transition?.easing ?? 'smoothstep';
      this._start = this.elapsedSeconds;
      this.transitionProgress = this._duration > 0 || loading ? 0 : 1;
      this.blendWeight = this.transitionProgress;
      if (this._duration === 0 && !loading) {
        this.activateVolumes();
      }
    }
    if (next.surfaceWetness !== undefined) {
      this.surfaceWetness = next.surfaceWetness;
    }
    this.material.surfaceWetness = this.surfaceWetness;
    this.zones = prepareWeatherZones(next.zones, target, this.elapsedSeconds, this.zones);
    this.lightning.configure(next, this.zones, this.elapsedSeconds);
    this._movingZones = next.zones.some((z) => z.driftVelocityEnu?.some((v) => v !== 0));
    this.fieldRevision++;
  }
  activateVolumes(publishAtlas?: () => void): void {
    this.loading = false;
    this._publishAtlas = publishAtlas;
    this._start = this.elapsedSeconds - this.transitionProgress * this._duration;
    if (this._duration === 0) {
      this._publishAtlas?.();
      this._publishAtlas = undefined;
      this._bridgeEnd = 0;
      this.toStyle = this.fromStyle = this._to.styleIndex;
      this.atlasWeight = 1;
      Object.assign(this.material, this._to);
      this.material.surfaceWetness = this.surfaceWetness;
      this._activePreset = this.configuration.preset;
      this.blendWeight = 1;
      this.transitionProgress = 1;
    }
    this.fieldRevision++;
  }
  advance(clockSeconds: number): void {
    const dt = this._clock === undefined ? 0 : clockSeconds - this._clock;
    this.elapsedSeconds += dt;
    // Integrate the velocity of the preceding interval. Changing wind steers the existing
    // cloud field without translating it by the entire time elapsed under the new wind.
    if (dt !== 0 && this.configuration.enabled) {
      const distance = dt * this.material.windSpeedMetresPerSecond;
      const angle = (this.material.windDirectionDegrees * Math.PI) / 180;
      this.eastDisplacementMetres += distance * Math.sin(angle);
      this.northDisplacementMetres += distance * Math.cos(angle);
    }
    if (this.configuration.enabled && this.configuration.surfaceWetness === undefined && dt > 0) {
      const rate = this.material.precipitationRateMmHr;
      const equilibrium = rate / (rate + 2);
      const tau = rate > 0 ? 240 / (1 + rate * 0.15) : 850;
      this.surfaceWetness = equilibrium + (this.surfaceWetness - equilibrium) * Math.exp(-dt / tau);
      this.material.surfaceWetness = this.surfaceWetness;
    }
    this._clock = clockSeconds;
    if (this.loading || this.transitionProgress === 1) {
      return;
    }
    const t = Math.min(1, Math.max(0, (this.elapsedSeconds - this._start) / this._duration));
    if (t === this.transitionProgress) {
      return;
    }
    const w =
      this._easing === 'linear'
        ? t
        : this._easing === 'easeInOut'
          ? t * t * t * (t * (t * 6 - 15) + 10)
          : t * t * (3 - 2 * t);
    blendWeather(this.material, this._from, this._to, w);
    this.blendWeight = w;
    if (this._bridgeEnd > 0 && w < this._bridgeEnd) {
      this.atlasWeight = this._startAtlasWeight + (1 - this._startAtlasWeight) * (w / this._bridgeEnd);
    } else {
      if (this._bridgeEnd > 0 && this.toStyle !== this._to.styleIndex) {
        this._publishAtlas?.();
        this._publishAtlas = undefined;
        this.fromStyle = this.toStyle;
        this.toStyle = this._to.styleIndex;
        this._startAtlasWeight = 0;
      }
      const remaining = (w - this._bridgeEnd) / (1 - this._bridgeEnd);
      this.atlasWeight = this._startAtlasWeight + (1 - this._startAtlasWeight) * remaining;
    }
    this.material.surfaceWetness = this.surfaceWetness;
    this.transitionProgress = t;
    if (t === 1) {
      this._activePreset = this.configuration.preset;
    }
    this.fieldRevision++;
  }
  retainedStyle(target: number): number {
    if (this.atlasWeight > 0 && this.atlasWeight < 1 && this.fromStyle !== this.toStyle) {
      if (target === this.fromStyle) {
        return this.toStyle;
      }
      if (target === this.toStyle) {
        return this.fromStyle;
      }
    }
    return this.atlasWeight < 0.5 ? this.fromStyle : this.toStyle;
  }
  needsVolumeHandoff(target: number): boolean {
    return (
      this.atlasWeight > 0 &&
      this.atlasWeight < 1 &&
      this.fromStyle !== this.toStyle &&
      target !== this.fromStyle &&
      target !== this.toStyle
    );
  }
  get drifting(): boolean {
    return this._movingZones;
  }
  queryAt(lon: number, lat: number, alt: number): WeatherSnapshot['localState'] {
    return evaluateWeatherAt(
      lon,
      lat,
      alt,
      this.material,
      this.zones,
      this.elapsedSeconds,
      this.lightning.activeNodes
    );
  }
  snapshot(
    status: WeatherSnapshot['status'],
    error: string | undefined,
    lon: number,
    lat: number,
    alt: number,
    cameraRevision: number,
    nowMs: number
  ): WeatherSnapshot {
    const last = this._published;
    const progress = this.transitionProgress;
    const changed =
      last.revision !== this.revision ||
      last.status !== status ||
      last.error !== error ||
      last.localState.activeLightningNodes !== this.lightning.activeNodes;
    const ended = progress === 1 && last.transitionProgress !== 1;
    if (
      !changed &&
      !ended &&
      (nowMs - this._publishedAt < 250 ||
        (last.transitionProgress === progress &&
          this._publishedCamera === cameraRevision &&
          !this._movingZones &&
          Math.abs(last.localState.surfaceWetness - this.surfaceWetness) < 0.001))
    ) {
      return last;
    }
    this._publishedAt = nowMs;
    this._publishedCamera = cameraRevision;
    this._published = Object.freeze({
      revision: this.revision,
      activeRevision:
        status === 'ready' ? this.revision : status === 'disabled' ? undefined : last.activeRevision,
      status,
      error,
      quality: this.configuration.quality,
      activePreset: this._activePreset,
      targetPreset: this.configuration.preset,
      transitionProgress: progress,
      localState: this.queryAt(lon, lat, alt),
      zones: this.configuration.zones,
    });
    return this._published;
  }
}
