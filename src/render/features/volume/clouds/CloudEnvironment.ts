import { WeatherVolumeLoader } from '../../weather/WeatherVolumeLoader.js';
import { weatherPresets } from '../../../../shared/weather/WeatherPresets.js';
import type { WeatherSystem } from '../../weather/WeatherSystem.js';
import type { WeatherConfiguration } from '../../../../shared/weather/WeatherConfiguration.js';
import type { Cartesian3 } from '@cesium/core';
import {
  defaultCloudLayers,
  type CloudAssetUrls,
  type CloudConfiguration,
} from '../../../../shared/volume/Clouds.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ResourceClient, ResourceOperation } from '../../../resources/ResourceClient.js';
import type { AtmosphereMedium } from '../../environment/atmosphere/AtmosphereMedium.js';
import { CloudTextureSet } from './CloudTextureSet.js';
import { CloudAtmosphereInputs } from './CloudAtmosphereInputs.js';
import { CloudScenePass } from './CloudScenePass.js';
import { usesPlanetCloud } from './CloudGlobalMapParameters.js';
import { captureCloudParameters, type CloudParameters } from './CloudParameters.js';
import { captureCloudRadianceParameters } from './CloudRadianceParameters.js';
import { decodeCloudCycloneVolume, type CloudCycloneVolumePayload } from './CloudCycloneVolume.js';

import { decodeCloudRegionalSeaVolume, type CloudRegionalSeaPayload } from './CloudRegionalSeaVolume.js';

interface Material {
  readonly assets: CloudAssetUrls | undefined;
  readonly globalMapUrl: string | undefined;
  readonly cycloneUrl: string | undefined;
  /** Undefined uses the bundled address. Null records an explicit disable. */
  readonly regionalSeaUrl: string | undefined | null;
  readonly textures: CloudTextureSet;
  references: number;
}
/** Scene-owned generation; records borrow it until all native View/surface readers retire. */
export interface CloudEnvironmentGeneration {
  readonly planetOnly: boolean;
  readonly weatherQuality?: WeatherConfiguration['quality'] | undefined;
  readonly weatherBase?: string | undefined;
  readonly material: Material;
  readonly inputs: CloudAtmosphereInputs;
  readonly controller: AbortController;
  pass: CloudScenePass | undefined;
  configuration: CloudConfiguration | undefined;
  parameters: CloudParameters | undefined;
  references: number;
  held: boolean;
}
const files = {
  weather: 'local_weather.png',
  turbulence: 'turbulence.png',
  shape: 'shape.bin',
  detail: 'shape_detail.bin',
  stbn: 'stbn.bin',
} as const;

/** Bounded cloud input owner beside NaturalEnvironment; it owns no frame driver or queue submission. */
export class CloudEnvironment {
  private readonly _volumes: WeatherVolumeLoader;
  private _volumeReady: Promise<void> | undefined;
  private _wantsVolumes = false;
  private _weatherOwners = 0;
  private _weights:
    | {
        base: string;
        promise: Promise<{ solarWeights: ArrayBuffer; localWeights: ArrayBuffer }>;
        operations: ResourceOperation<unknown>[];
      }
    | undefined;
  private _current: CloudEnvironmentGeneration | undefined;
  private _pending: CloudEnvironmentGeneration | undefined;
  private _preparing: CloudEnvironmentGeneration | undefined;
  private _start: number | undefined;
  private _encodedMips = false;
  private _encodedSky = false;
  private _destroyed = false;
  private readonly _defaultRegionalSeaUrl: string | undefined;
  readonly radiance = captureCloudRadianceParameters();
  /**
   * @param backend Existing Scene GPU owner.
   * @param resources Original Resource dedicated-port client.
   * @param radii Actual ECEF ellipsoid radii.
   * @param defaultBase True Scene Worker entry-derived cloud directory, absent for blob/data workers.
   * @param onReady Actual accepted preparation transition.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    private readonly _radii: Readonly<Cartesian3>,
    private readonly _defaultBase: string | undefined,
    private readonly _onReady: () => void
  ) {
    this._volumes = new WeatherVolumeLoader(_backend, _resources);
    this._defaultRegionalSeaUrl =
      _defaultBase === undefined ? undefined : new URL('regional_cloud_sea_512.mzcs', _defaultBase).href;
  }
  selectWeather(
    configuration: WeatherConfiguration,
    fromStyle: number,
    transition: boolean,
    deferUpload = false
  ): Promise<void> | undefined {
    this._wantsVolumes =
      configuration.enabled &&
      (configuration.preset !== 'clear' || transition || configuration.zones.length > 0);
    if (!this._wantsVolumes) {
      this._volumes.cancel();
      this._volumeReady = undefined;
      if (this._weatherOwners === 0) {
        this._volumes.destroy();
      }
      return undefined;
    }
    const style = weatherPresets[configuration.preset].styleIndex;
    const zone = [...configuration.zones]
      .reverse()
      .find((z) => z.preset !== undefined && weatherPresets[z.preset].styleIndex !== style);
    const other = transition
      ? fromStyle
      : zone?.preset === undefined
        ? undefined
        : weatherPresets[zone.preset].styleIndex;
    this._volumeReady = this._volumes.select(
      configuration.assetBaseUrl ?? this._defaultBase!,
      style,
      other,
      deferUpload
    );
    return this._volumeReady;
  }
  readonly publishWeatherVolume = (): void => this._volumes.publish();
  /** Check only URL derivability at receiving ingress, before requested configuration changes.
   * @param configuration Captured replacement.
   * @throws TypeError if an enabled blob/data worker has no complete explicit asset set.
   */
  admit(configuration: CloudConfiguration, weather?: WeatherConfiguration): void {
    if (weather?.enabled && weather.assetBaseUrl === undefined && this._defaultBase === undefined) {
      throw new TypeError('Weather in a blob/data Scene Worker requires weather.assetBaseUrl.');
    }
    if (configuration.enabled && configuration.assets === undefined && this._defaultBase === undefined) {
      throw new TypeError(
        'Clouds in a blob/data Scene Worker require explicit weather/turbulence/shape/detail/stbn asset URLs.'
      );
    }
    if (
      configuration.enabled &&
      configuration.cyclones.length > 0 &&
      this.resolveCycloneUrl(configuration) === undefined
    ) {
      throw new TypeError(
        'Cloud cyclones in a blob/data Scene Worker require an explicit cyclone .mzcv URL.'
      );
    }
  }
  /** Resolve the lazy-loaded .mzcv 3D volume URL; undefined when no cyclone is active (0 extra fetch). */
  resolveCycloneUrl(configuration: CloudConfiguration): string | undefined {
    if (configuration.cyclones.length === 0) {
      return undefined;
    }
    const explicit = configuration.cyclones.find((entry) => entry.url !== undefined)?.url;
    if (explicit !== undefined) {
      return explicit;
    }
    return this._defaultBase === undefined
      ? undefined
      : new URL('cyclone_cat5_384.mzcv', this._defaultBase).href;
  }
  /** A blob/data worker without an override keeps its existing cloud material. */
  resolveRegionalSeaUrl(configuration: CloudConfiguration): string | undefined {
    if (!configuration.regionalSea.enabled) {
      return undefined;
    }
    return configuration.regionalSea.url ?? this._defaultRegionalSeaUrl;
  }
  /** Prepare actual inputs, returning only a complete sky/pass generation; unfinished rows advance in original frames.
   * @param configuration Captured enabled clouds.
   * @param medium Real accepted atmosphere owner.
   * @param signal Current record preparation cancellation.
   * @returns Ready borrowed generation, or undefined until accepted preparation completes.
   * @throws Actual resource/native/cancellation error, leaving current usable.
   */
  async prepare(
    configuration: CloudConfiguration,
    medium: AtmosphereMedium,
    signal: AbortSignal,
    weather?: WeatherSystem
  ): Promise<CloudEnvironmentGeneration | undefined> {
    this.admit(configuration, weather?.configuration);
    if (weather !== undefined) {
      // A zone or preset command may replace just the asset request while this record still owns the same medium.
      let ready = this._volumeReady;
      while (ready !== undefined) {
        try {
          await ready;
        } catch (error) {
          if (ready === this._volumeReady) {
            throw error;
          }
        }
        signal.throwIfAborted();
        if (ready === this._volumeReady) {
          break;
        }
        ready = this._volumeReady;
      }
    }
    const generation = medium.scheduler.active!.generation;
    if (
      this._current?.inputs.lease.generation === generation &&
      this.matchesMaterial(this._current, configuration, weather?.configuration)
    ) {
      return this._current;
    }
    if (
      this._pending !== undefined &&
      (this._pending.inputs.lease.generation !== generation ||
        !this.matchesMaterial(this._pending, configuration, weather?.configuration))
    ) {
      this._retire(this._pending);
      this._pending = undefined;
    }
    if (this._pending === undefined) {
      let material: Material | undefined;
      let inputs: CloudAtmosphereInputs | undefined;
      try {
        if (this._current !== undefined && this._matchesTextures(this._current, configuration)) {
          material = this._current.material;
          material.references++;
        } else {
          const cycloneUrl = this.resolveCycloneUrl(configuration);
          const regionalSeaUrl = this.resolveRegionalSeaUrl(configuration);
          material = {
            assets: configuration.assets,
            globalMapUrl: configuration.globalMap.url,
            cycloneUrl,
            regionalSeaUrl: configuration.regionalSea.enabled ? configuration.regionalSea.url : null,
            textures: await this._load(
              configuration.assets,
              configuration.globalMap.url,
              signal,
              cycloneUrl,
              regionalSeaUrl
            ),
            references: 1,
          };
        }
        inputs = await CloudAtmosphereInputs.prepare(this._backend, medium, signal);
        if (signal.aborted) {
          throw signal.reason;
        }
        if (this._destroyed) {
          throw new Error('Cloud environment retired.');
        }
        this._pending = {
          planetOnly: this.selectsPlanet(configuration, weather !== undefined),
          weatherQuality: weather?.configuration.quality,
          weatherBase: weather?.configuration.assetBaseUrl,
          material,
          inputs,
          controller: new AbortController(),
          pass: undefined,
          configuration: undefined,
          parameters: undefined,
          references: 0,
          held: true,
        };
        if (weather !== undefined) {
          this._weatherOwners++;
        }
        material = undefined;
        inputs = undefined;
      } finally {
        inputs?.destroy();
        if (material !== undefined) {
          this._releaseMaterial(material);
        }
      }
    }
    const pending = this._pending;
    if (pending.inputs.current === undefined || !pending.material.textures.prepared) {
      return undefined;
    }
    if (pending.pass === undefined) {
      const active = this._current;
      const cache =
        weather !== undefined &&
        active?.material === pending.material &&
        active.weatherQuality === pending.weatherQuality &&
        active.weatherBase === pending.weatherBase &&
        active.inputs.lease.resolved.parameters.bottomRadius ===
          pending.inputs.lease.resolved.parameters.bottomRadius
          ? active.pass?.weatherGpu
          : undefined;
      pending.pass = await CloudScenePass.create({
        planetOnly: pending.planetOnly,
        ...(weather === undefined
          ? {}
          : {
              weather,
              weatherVolumes: this._volumes,
              weatherQuality: pending.weatherQuality!,
              ...(cache
                ? { weatherCache: cache }
                : await this._loadWeights(pending.weatherBase ?? this._defaultBase!)),
            }),
        backend: this._backend,
        textures: pending.material.textures,
        atmosphere: pending.inputs,
        ellipsoidRadii: this._radii,
        parameters: this.parameters(pending, configuration),
        radiance: this.radiance,
        globalMap: configuration.globalMap,
        defaultLayers: this.usesDefaultLayers(configuration),
        cyclones: configuration.cyclones,
        motion: configuration.motion,
        regionalSea: configuration.regionalSea,
        signal: pending.controller.signal,
      });
    }
    if (signal.aborted) {
      throw signal.reason;
    }
    return pending;
  }
  /** A mode switch prepares a new pass before adoption. Ordinary density edits keep the existing generation. */
  matchesMaterial(
    generation: CloudEnvironmentGeneration,
    configuration: CloudConfiguration,
    weather?: WeatherConfiguration
  ): boolean {
    return (
      generation.weatherQuality === weather?.quality &&
      generation.weatherBase === weather?.assetBaseUrl &&
      this._matchesTextures(generation, configuration) &&
      generation.planetOnly === this.selectsPlanet(configuration, weather !== undefined)
    );
  }
  /** Use the same asset admission as _load, including the bundled map and blob-worker fallback. */
  selectsPlanet(configuration: CloudConfiguration, weatherEnabled: boolean): boolean {
    return usesPlanetCloud(
      configuration.globalMap,
      this.usesDefaultLayers(configuration),
      configuration.globalMap.url !== undefined || this._defaultBase !== undefined,
      configuration.cyclones,
      configuration.regionalSea,
      this.resolveRegionalSeaUrl(configuration) !== undefined,
      !weatherEnabled
    );
  }
  private _matchesTextures(
    generation: CloudEnvironmentGeneration,
    configuration: CloudConfiguration
  ): boolean {
    const material = generation.material;
    const regionalSeaUrl =
      material.regionalSeaUrl === undefined
        ? this._defaultRegionalSeaUrl
        : (material.regionalSeaUrl ?? undefined);
    return (
      material.assets === configuration.assets &&
      material.globalMapUrl === configuration.globalMap.url &&
      material.cycloneUrl === this.resolveCycloneUrl(configuration) &&
      regionalSeaUrl === this.resolveRegionalSeaUrl(configuration)
    );
  }
  usesDefaultLayers(configuration: CloudConfiguration): boolean {
    return configuration.layers === defaultCloudLayers;
  }
  /**
   * @param generation Borrowed native generation.
   * @param configuration Captured density controls.
   * @returns Captured fixed-density ABI for record adoption; no frame-time packing.
   */
  parameters(generation: CloudEnvironmentGeneration, configuration: CloudConfiguration): CloudParameters {
    if (
      generation.parameters !== undefined &&
      generation.configuration?.coverage === configuration.coverage &&
      generation.configuration.layers === configuration.layers
    ) {
      generation.configuration = configuration;
      return generation.parameters;
    }
    if (generation.configuration !== configuration) {
      generation.parameters = captureCloudParameters({
        layers: configuration.layers,
        coverage: configuration.coverage,
        bottomRadius: generation.inputs.lease.resolved.parameters.bottomRadius,
      });
      generation.configuration = configuration;
    }
    return generation.parameters!;
  }
  /**
   * @param generation Record's ready generation.
   * @returns No value; native readers keep their parent until release.
   */
  retain(generation: CloudEnvironmentGeneration): void {
    generation.references++;
  }
  /**
   * @param generation Record whose readers have already retired.
   * @returns No value.
   */
  release(generation: CloudEnvironmentGeneration): void {
    generation.references--;
    if (!generation.held && generation.references === 0) {
      this._destroyGeneration(generation);
    }
  }
  /** Publish generation pins only after its complete record is adopted.
   * @param generation New active generation, absent when clouds are disabled.
   * @returns No value; prior readers retire independently.
   */
  adopt(generation: CloudEnvironmentGeneration | undefined): void {
    if (this._current === generation && (generation !== undefined || this._pending === undefined)) {
      return;
    }
    const previous = this._current;
    this._current = generation;
    if (this._pending === generation) {
      this._pending = undefined;
    } else if (this._pending !== undefined) {
      this._retire(this._pending);
      this._pending = undefined;
    }
    if (previous !== undefined) {
      this._retire(previous);
    }
  }
  /** Stop only unpublished preparation at a real disable/input-replacement boundary; current readers stay live. */
  cancelPending(): void {
    if (this._pending !== undefined) {
      this._retire(this._pending);
      this._pending = undefined;
    }
  }
  /** Encode only unfinished preparation, spending the original FrameLoadBudget slot for each sky row.
   * @param encoder Original Scene encoder.
   * @param admit Original frame preparation admission.
   */
  beginFrame(encoder: GPUCommandEncoder, admit: () => boolean): void {
    const pending = this._pending;
    if (pending === undefined || pending.pass !== undefined) {
      return;
    }
    this._preparing = pending;
    this._start = this._backend.frameSubmissionSerial;
    this._encodedMips = !pending.material.textures.prepared;
    this._encodedSky = pending.inputs.current === undefined;
    if (this._encodedMips) {
      pending.material.textures.encodeMipmaps(encoder);
    }
    if (this._encodedSky) {
      pending.inputs.beginFrame(admit);
      pending.inputs.encode(encoder);
    }
  }
  /** Settle only the original actual serial; the one completion event wakes record preparation. */
  endFrame(): void {
    if (this._start === undefined) {
      return;
    }
    const pending = this._preparing!;
    const accepted = this._backend.frameSubmissionSerial !== this._start;
    const wasReady = pending.inputs.current !== undefined && pending.material.textures.prepared;
    if (this._encodedMips) {
      pending.material.textures.settlePreparation(accepted);
    }
    if (this._encodedSky) {
      pending.inputs.endFrame();
    }
    this._start = undefined;
    this._preparing = undefined;
    if (!wasReady && pending.inputs.current !== undefined && pending.material.textures.prepared) {
      this._onReady();
    }
  }
  /** Retire prepared consumers first; live record references are released by NaturalEnvironment before this call. */
  destroy(): void {
    this._destroyed = true;
    this._weights?.operations.forEach((op) => op.cancel());
    this._weights = undefined;
    if (this._pending !== undefined) {
      this._retire(this._pending);
    }
    if (this._current !== undefined) {
      this._retire(this._current);
    }
    this._pending = undefined;
    this._current = undefined;
    this._volumes.destroy();
  }
  /**
   * @private Cancel actual pending native work; a retained record keeps the generation alive.
   */
  private _retire(generation: CloudEnvironmentGeneration): void {
    generation.held = false;
    generation.controller.abort();
    if (generation.references === 0) {
      this._destroyGeneration(generation);
    }
  }
  /**
   * @private Native readers precede atmosphere lease/material parents.
   */
  private _destroyGeneration(generation: CloudEnvironmentGeneration): void {
    generation.pass?.destroy();
    generation.inputs.destroy();
    this._releaseMaterial(generation.material);
    if (generation.weatherQuality !== undefined && --this._weatherOwners === 0 && !this._wantsVolumes) {
      // Old environment records can draw until their replacement is adopted. Release the shared atlas after their views retire.
      this._volumes.destroy();
    }
  }
  /**
   * @private Shared material textures survive medium/record/profile replacement.
   */
  private _releaseMaterial(material: Material): void {
    if (--material.references === 0) {
      material.textures.destroy();
    }
  }
  /**
   * @private Keep both admissions under one owner: the second fetch can throw synchronously at capacity.
   */
  private _loadWeights(base: string): Promise<{ solarWeights: ArrayBuffer; localWeights: ArrayBuffer }> {
    if (this._weights?.base === base) {
      return this._weights.promise;
    }
    this._weights?.operations.forEach((op) => op.cancel());
    const operations: ResourceOperation<unknown>[] = [];
    const requests = ['solar_student_v2.bin', 'local_student_v1.bin'].map(async (file) => {
      const operation = this._resources.fetch({ url: new URL(file, base).href, responseType: 'arraybuffer' });
      operations.push(operation);
      return operation.promise;
    });
    const promise = Promise.all(requests)
      .then(([solarWeights, localWeights]) => {
        if (!(solarWeights instanceof ArrayBuffer) || solarWeights.byteLength !== 17312) {
          throw new TypeError('Solar Student V2 requires exactly 17,312 bytes.');
        }
        if (!(localWeights instanceof ArrayBuffer) || localWeights.byteLength !== 2000) {
          throw new TypeError('Local-Light Student requires exactly 2,000 bytes.');
        }
        return { solarWeights, localWeights };
      })
      .catch((error: unknown) => {
        operations.forEach((op) => op.cancel());
        if (this._weights?.operations === operations) {
          this._weights = undefined;
        }
        throw error;
      });
    this._weights = { base, operations, promise };
    return promise;
  }
  private async _load(
    assets: CloudAssetUrls | undefined,
    customGlobalMapUrl: string | undefined,
    signal: AbortSignal,
    cycloneUrl?: string,
    regionalSeaUrl?: string
  ): Promise<CloudTextureSet> {
    const urls =
      assets ??
      (Object.fromEntries(
        Object.entries(files).map(([name, file]) => [name, new URL(file, this._defaultBase!).href])
      ) as unknown as CloudAssetUrls);
    const globalMapUrl =
      customGlobalMapUrl ??
      (this._defaultBase === undefined ? undefined : new URL('global_clouds_4k.jpg', this._defaultBase).href);
    const highAltDetailUrl =
      this._defaultBase === undefined ? undefined : new URL('high_alt_clouds.png', this._defaultBase).href;
    const operations: ResourceOperation<unknown>[] = [];
    let imageCount = 0;
    let globalMapIndex = -1;
    let highAltDetailIndex = -1;
    let cycloneIndex = -1;
    let regionalSeaIndex = -1;
    let launchError: unknown;
    try {
      for (const name of ['weather', 'turbulence'] as const) {
        operations.push(
          this._resources.image({
            url: urls[name],
            flipY: true,
            premultiplyAlpha: false,
            skipColorSpaceConversion: true,
            signal,
          })
        );
        imageCount++;
      }
      if (globalMapUrl !== undefined) {
        globalMapIndex = imageCount;
        operations.push(
          this._resources.image({
            url: globalMapUrl,
            flipY: false,
            premultiplyAlpha: false,
            skipColorSpaceConversion: true,
            signal,
          })
        );
        imageCount++;
      }
      if (highAltDetailUrl !== undefined) {
        highAltDetailIndex = imageCount;
        operations.push(
          this._resources.image({
            url: highAltDetailUrl,
            flipY: false,
            premultiplyAlpha: false,
            skipColorSpaceConversion: true,
            signal,
          })
        );
        imageCount++;
      }
      for (const name of ['shape', 'detail', 'stbn'] as const) {
        operations.push(this._resources.fetch({ url: urls[name], responseType: 'arraybuffer', signal }));
      }
      if (cycloneUrl !== undefined) {
        cycloneIndex = operations.length;
        operations.push(this._resources.fetch({ url: cycloneUrl, responseType: 'arraybuffer', signal }));
      }
      if (regionalSeaUrl !== undefined) {
        regionalSeaIndex = operations.length;
        operations.push(this._resources.fetch({ url: regionalSeaUrl, responseType: 'arraybuffer', signal }));
      }
    } catch (error) {
      launchError = error;
      for (const operation of operations) {
        operation.cancel();
      }
    }
    const values = await Promise.allSettled(
      operations.map((operation) =>
        operation.promise.catch((error) => {
          for (const sibling of operations) {
            sibling.cancel();
          }
          throw error;
        })
      )
    );
    const images: ImageBitmap[] = [];
    for (let i = 0; i < imageCount; i++) {
      const result = values[i]!;
      if (result.status === 'fulfilled') {
        images.push(result.value as ImageBitmap);
      }
    }
    try {
      if (launchError !== undefined) {
        throw launchError;
      }
      const failed = values.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') {
        throw failed.reason;
      }
      if (signal.aborted) {
        throw signal.reason;
      }
      const volumes = values.slice(imageCount, imageCount + 3).map((result, index) => {
        const data = (result as PromiseFulfilledResult<unknown>).value;
        const dimensions = (
          [
            [128, 128, 128],
            [32, 32, 32],
            [128, 128, 64],
          ] as const
        )[index]!;
        if (
          !(data instanceof ArrayBuffer) ||
          data.byteLength !== dimensions[0] * dimensions[1] * dimensions[2]
        ) {
          throw new TypeError('Cloud raw volume has an invalid fixed byte layout.');
        }
        return {
          data: new Uint8Array(data),
          width: dimensions[0],
          height: dimensions[1],
          depth: dimensions[2],
        };
      });
      let cycloneVolume: CloudCycloneVolumePayload | undefined;
      if (cycloneIndex >= 0) {
        const rawCyclone = (values[cycloneIndex] as PromiseFulfilledResult<unknown>).value;
        if (!(rawCyclone instanceof ArrayBuffer)) {
          throw new TypeError('Cloud cyclone volume fetch did not return an ArrayBuffer.');
        }
        cycloneVolume = await decodeCloudCycloneVolume(rawCyclone);
        if (signal.aborted) {
          throw signal.reason;
        }
      }
      let regionalSea: CloudRegionalSeaPayload | undefined;
      if (regionalSeaIndex >= 0) {
        const bytes = (values[regionalSeaIndex] as PromiseFulfilledResult<ArrayBuffer>).value;
        regionalSea = await decodeCloudRegionalSeaVolume(bytes);
        if (signal.aborted) {
          throw signal.reason;
        }
      }
      const maximum = this._backend.device.limits.maxTextureDimension2D;
      for (const image of images) {
        if (image.width > maximum || image.height > maximum) {
          throw new RangeError('Cloud bitmap exceeds the GPU 2D dimension limit.');
        }
      }
      const globalMap = globalMapIndex >= 0 ? images[globalMapIndex] : undefined;
      const highAltDetail = highAltDetailIndex >= 0 ? images[highAltDetailIndex] : undefined;
      if (globalMap !== undefined && globalMap.width !== 2 * globalMap.height) {
        throw new RangeError('Cloud global map must be a 2:1 equirectangular bitmap.');
      }
      return await CloudTextureSet.create(
        this._backend,
        {
          weather: images[0]!,
          turbulence: images[1]!,
          ...(globalMap === undefined ? {} : { globalMap }),
          ...(highAltDetail === undefined ? {} : { highAltDetail }),
          ...(cycloneVolume === undefined ? {} : { cycloneVolume }),
          ...(regionalSea === undefined ? {} : { regionalSea }),
          shape: volumes[0]!,
          detail: volumes[1]!,
          stbn: volumes[2]!,
        },
        signal
      );
    } finally {
      for (const image of images) {
        image.close();
      }
    }
  }
}
