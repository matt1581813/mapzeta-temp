import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';
import { readWeatherOperation, type WeatherOperation } from '../shared/protocol/WeatherProtocol.js';
import { disabledWeatherSnapshot } from '../shared/weather/WeatherConfiguration.js';
import type {
  WeatherOptions,
  WeatherPresetId,
  WeatherQualityMode,
  WeatherZoneOptions,
  WeatherTransitionOptions,
  WeatherParametersOptions,
  WeatherSnapshot,
  LightningStrikeRequest,
  WeatherLightningEventDetail,
} from '../shared/weather/WeatherTypes.js';

/** Scene Worker control channel. State changes and local queries always use the authoritative clock and zones. */
export class WeatherHandle extends EventTarget {
  constructor(private readonly _bridge: SceneWorkerClient) {
    super();
    _bridge.addEventListener('lightning', this._lightning);
    _bridge.addEventListener('weatherState', this._changed);
  }
  getSnapshot(): WeatherSnapshot {
    this._bridge.requireLive();
    return this._bridge.snapshot.weather ?? disabledWeatherSnapshot;
  }
  configure(configuration: WeatherOptions): Promise<WeatherSnapshot> {
    return this._change({ type: 'configureWeather', configuration });
  }
  setPreset(preset: WeatherPresetId, overrides?: WeatherParametersOptions): Promise<WeatherSnapshot> {
    return this._change({
      type: 'setWeatherPreset',
      preset,
      ...(overrides === undefined ? {} : { overrides }),
    });
  }
  transitionTo(
    target: WeatherParametersOptions & { readonly preset?: WeatherPresetId },
    options: WeatherTransitionOptions
  ): Promise<WeatherSnapshot> {
    return this._change({ type: 'transitionWeather', target, options });
  }
  setZones(zones: readonly WeatherZoneOptions[]): Promise<WeatherSnapshot> {
    return this._change({ type: 'setWeatherZones', zones });
  }
  upsertZone(zone: WeatherZoneOptions): Promise<WeatherSnapshot> {
    return this._change({ type: 'upsertWeatherZone', zone });
  }
  removeZone(id: string): Promise<WeatherSnapshot> {
    return this._change({ type: 'removeWeatherZone', id });
  }
  setQuality(quality: WeatherQualityMode): Promise<WeatherSnapshot> {
    return this._change({ type: 'setWeatherQuality', quality });
  }
  async queryAt(
    longitudeDegrees: number,
    latitudeDegrees: number,
    altitudeMetres = 0
  ): Promise<WeatherSnapshot['localState']> {
    const op = { type: 'queryWeatherAt' as const, longitudeDegrees, latitudeDegrees, altitudeMetres };
    return this._bridge.queryWeather(readWeatherOperation(op.type, op) as typeof op);
  }
  async triggerLightning(request: LightningStrikeRequest): Promise<WeatherLightningEventDetail> {
    return this._bridge.triggerWeatherLightning(readWeatherOperation('triggerLightning', { request }));
  }
  /** @internal Remove the Viewer-owned event subscription. */
  destroy(): void {
    this._bridge.removeEventListener('lightning', this._lightning);
    this._bridge.removeEventListener('weatherState', this._changed);
  }
  private readonly _lightning = (event: Event): void => {
    this.dispatchEvent(
      new CustomEvent<WeatherLightningEventDetail>('lightning', {
        detail: (event as CustomEvent<WeatherLightningEventDetail>).detail,
      })
    );
  };
  private readonly _changed = (event: Event): void => {
    this.dispatchEvent(new CustomEvent('change', { detail: (event as CustomEvent<WeatherSnapshot>).detail }));
  };
  private async _change(op: WeatherOperation): Promise<WeatherSnapshot> {
    const snapshot = await this._bridge.request(readWeatherOperation(op.type, op));
    return snapshot.weather!;
  }
}
