// Ordinary celestial lifetime and physical disk behavior adapted from accepted Cesium (Apache-2.0).
import { Ellipsoid } from '@cesium/core';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ResourceClient } from '../../../resources/ResourceClient.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { EnvironmentConfigurationSnapshot } from '../../../../shared/environment/EnvironmentConfiguration.js';
import type { NaturalLightInput } from '../lighting/NaturalLightingState.js';
import {
  getScenePreExposure,
  getDisplayExposureMultiplier,
} from '../../../../shared/color/SceneColorEncoding.js';
import { CelestialBodyResources } from './CelestialBodyResources.js';
import type { PreparedCelestialView } from './CelestialBodyResources.js';
import { SolarViewState, SOLAR_LUMINANCE } from './SolarViewState.js';
import type { SolarView } from './SolarViewState.js';
import { LunarViewState } from './LunarViewState.js';
import { LunarTexture } from './LunarTexture.js';
import type { NaturalCelestialState } from './NaturalCelestialState.js';
import { isSolarDiskOutsideView, isLunarDiskOutsideView } from './isCelestialBodyOutsideView.js';
import moonTextureUrl from './moonTextureUrl.js';

interface Dependencies {
  view: number;
  projection: number;
  celestial: number;
  configuration: number;
  earth: Ellipsoid | undefined;
}
interface SolarRecord {
  readonly program: CelestialBodyResources;
  readonly state: SolarViewState;
  readonly dependencies: Dependencies;
  binding: PreparedCelestialView | undefined;
  ready: boolean;
  outside: boolean;
  error: unknown;
}
interface LunarRecord {
  readonly key: string;
  program: CelestialBodyResources | undefined;
  readonly state: LunarViewState;
  readonly texture: LunarTexture;
  readonly controller: AbortController;
  readonly dependencies: Dependencies;
  binding: PreparedCelestialView | undefined;
  ready: boolean;
  outside: boolean;
}
export interface SolarDraw {
  readonly program: CelestialBodyResources;
  readonly binding: PreparedCelestialView;
}
export interface LunarDraw {
  readonly program: CelestialBodyResources;
  readonly binding: PreparedCelestialView;
}

/** Stable programs, numeric workspaces and one current/one pending lunar image. Size-dependent layers belong to CelestialTargets. */
export class CelestialEnvironment {
  private _configuration: EnvironmentConfigurationSnapshot | undefined;
  private _light: NaturalLightInput | undefined;
  private _perspective = true;
  private _destroyed = false;
  private _revision = 0;
  private _moonKey = '';
  private _moonFailureKey: string | undefined;
  private _sun: SolarRecord | undefined;
  private _moon: LunarRecord | undefined;
  private _moonPending: LunarRecord | undefined;
  private _sunWork: Promise<void> | undefined;
  private _moonWork: Promise<void> | undefined;
  private _error: unknown;
  private _sunDraw: SolarDraw | undefined;
  private _moonDraw: LunarDraw | undefined;
  private _sunScale = 1;
  private _moonScale = 1;
  private _sunExposure = 1;
  private _moonExposure = 1;
  /**
   * @param backend Existing sole Scene GPU owner.
   * @param resources Existing Resource Worker client.
   * @param changed Native preparation/error notification, never a frame notification.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _resources: ResourceClient,
    private readonly _changed: () => void
  ) {}
  /** Apply already captured configuration at its owner boundary; storage photometry is never derived per frame.
   * 修改信息：Codex，2026-10-30 — a removed Sun retires without applying the new no-Sun storage scale to its old GPU consumer.
   * @param configuration Immutable requested environment.
   * @param light Actual existing Scene source, copied by numeric owners at this boundary.
   * @returns No value; new URL/radii cancels only the unpublished generation, leaving a ready previous image drawable.
   */
  configure(configuration: EnvironmentConfigurationSnapshot, light: NaturalLightInput): void {
    this._configuration = configuration;
    this._light = light;
    this._revision++;
    this._error = undefined;
    this._moonFailureKey = undefined;
    const moon = configuration.moon;
    this._moonKey = moon === undefined ? '' : JSON.stringify([moon.textureUrl, ...moon.radii]);
    const exposure = configuration.naturalLighting.exposureEV100;
    this._sunScale = getScenePreExposure(exposure, configuration.sun === undefined ? 0 : SOLAR_LUMINANCE);
    this._sunExposure = getDisplayExposureMultiplier(exposure, this._sunScale);
    if (this._sun?.error !== undefined) {
      this._releaseSun(this._sun);
      this._sun = undefined;
    }
    // With no requested Sun, _sunScale is derived for zero radiance and may be
    // too large for a real solar disk. _sync retires the removed old record in
    // this same configuration turn; it must not receive that unrelated scale.
    if (configuration.sun !== undefined) {
      this._configureSun(this._sun);
    }
    this._configureMoon(this._moon);
    this._configureMoon(this._moonPending);
    this._sync();
  }
  /**
   * @param perspective Actual current depth convention; user Worker tasks can change it without an API command.
   * @returns No value; prepare/cancel only at real projection-mode transitions.
   */
  setPerspective(perspective: boolean): void {
    if (this._perspective === perspective) {
      return;
    }
    this._perspective = perspective;
    this._sync();
  }
  /** Adopt completed programs at the frame boundary and update only genuinely changed numeric dependencies.
   * @param view Borrowed authoritative Camera inputs.
   * @param celestial Scene Clock ephemeris, including lazy real lunar orientation.
   * @param earth Visible opaque globe only; absent/hidden globes cannot occlude the disks.
   * @returns No value; current draw records retain their identities until actual program replacement.
   */
  updateFrame(view: FrameView, celestial: NaturalCelestialState, earth: Ellipsoid | undefined): void {
    if (this._moonPending?.ready) {
      const old = this._moon;
      this._moon = this._moonPending;
      this._moonPending = undefined;
      if (old !== undefined) {
        this._releaseMoon(old);
      }
      this._changed();
    }
    const configuration = this._configuration;
    this._sunDraw = undefined;
    this._moonDraw = undefined;
    if (!this._perspective || configuration === undefined) {
      return;
    }
    const sun = this._sun;
    if (configuration.sun?.show && sun?.ready) {
      if (this._changedInputs(sun.dependencies, view, celestial, earth)) {
        sun.state.updateFrame(view, celestial, earth);
        sun.program.markChanged(sun.binding!);
        sun.outside = isSolarDiskOutsideView(sun.state.frame);
      }
      if (!sun.outside) {
        this._sunDraw = sun as SolarRecord & SolarDraw;
      }
    }
    const moon = this._moon;
    if (configuration.moon?.show && moon?.ready) {
      if (this._changedInputs(moon.dependencies, view, celestial, earth)) {
        moon.state.updateFrame(view, celestial, earth);
        moon.program!.markChanged(moon.binding!);
        moon.outside = isLunarDiskOutsideView(moon.state.frame);
      }
      if (!moon.outside) {
        this._moonDraw = moon as LunarRecord & LunarDraw;
      }
    }
  }
  /**
   * @returns Ready, conservatively visible program/binding; undefined requires transparent content in that layer.
   */
  get sunDraw(): SolarDraw | undefined {
    return this._sunDraw;
  }
  /**
   * @returns Current borrowed physical solar view only when this frame actually draws the disk; hidden/culled/unready input cannot revive old Bloom.
   */
  get sunView(): SolarView | undefined {
    return this._sunDraw === undefined ? undefined : this._sun!.state.frame;
  }
  /**
   * @returns Ready, conservatively visible lunar generation, including an older image while replacement prepares.
   */
  get moonDraw(): LunarDraw | undefined {
    return this._moonDraw;
  }
  /**
   * @returns Configuration/program-derived inverse solar storage compensation.
   */
  get sunExposureMultiplier(): number {
    return this._sunExposure;
  }
  /**
   * @returns Configuration/program-derived inverse lunar storage compensation.
   */
  get moonExposureMultiplier(): number {
    return this._moonExposure;
  }
  /**
   * @returns Sticky failure of the actual requested generation; stale cancelled work cannot replace it.
   */
  get error(): unknown {
    return this._error;
  }
  /**
   * @returns Whether every currently visible requested program is prepared; clipping does not change requested readiness.
   */
  get ready(): boolean {
    const configuration = this._configuration;
    return (
      !this._perspective ||
      configuration === undefined ||
      ((!configuration.sun?.show || this._sun?.ready === true) &&
        (!configuration.moon?.show || (this._moon?.key === this._moonKey && this._moon.ready)))
    );
  }
  /**
   * @returns No value; cancel pending image/publication and retire native consumers before their texture parents.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    if (this._sun !== undefined) {
      this._releaseSun(this._sun);
    }
    this._sun = undefined;
    if (this._moon !== undefined) {
      this._releaseMoon(this._moon);
    }
    this._moon = undefined;
    if (this._moonPending !== undefined) {
      this._releaseMoon(this._moonPending);
    }
    this._moonPending = undefined;
    this._sunDraw = undefined;
    this._moonDraw = undefined;
  }
  /**
   * @private Actual configuration/visibility transitions own preparation. A cancelled native operation must settle before a new one is started.
   */
  private _sync(): void {
    const configuration = this._configuration;
    if (this._destroyed || configuration === undefined) {
      return;
    }
    if (configuration.sun === undefined || !configuration.sun.show || !this._perspective) {
      if (this._sun !== undefined && !this._sun.ready) {
        this._releaseSun(this._sun);
        this._sun = undefined;
      }
      if (configuration.sun === undefined && this._sun !== undefined) {
        this._releaseSun(this._sun);
        this._sun = undefined;
      }
    } else if (this._sun === undefined && this._sunWork === undefined) {
      this._startSun();
    }
    if (
      this._moonPending !== undefined &&
      (!this._perspective || !configuration.moon?.show || this._moonPending.key !== this._moonKey)
    ) {
      this._releaseMoon(this._moonPending);
      this._moonPending = undefined;
    }
    if (configuration.moon === undefined && this._moon !== undefined) {
      this._releaseMoon(this._moon);
      this._moon = undefined;
    }
    if (
      this._perspective &&
      configuration.moon?.show &&
      this._moon?.key !== this._moonKey &&
      this._moonPending === undefined &&
      this._moonWork === undefined &&
      this._moonFailureKey !== this._moonKey
    ) {
      this._startMoon();
    }
  }
  /**
   * @private Prepare one physical solar pipeline/pages address, keeping native late completion tied to its exact owner.
   */
  private _startSun(): void {
    const state = new SolarViewState();
    const record: SolarRecord = {
      state,
      program: new CelestialBodyResources(this._backend, { kind: 'sun', format: 'rgba16float' }),
      binding: undefined,
      ready: false,
      outside: true,
      error: undefined,
      dependencies: _dependencies(),
    };
    this._sun = record;
    this._configureSun(record);
    this._sunWork = this._prepareSun(record).finally(() => {
      this._sunWork = undefined;
      this._sync();
    });
  }
  /**
   * @private Native Sun preparation errors belong only to the still-requested record.
   */
  private async _prepareSun(record: SolarRecord): Promise<void> {
    try {
      await record.program.prepare();
      if (this._sun !== record || this._destroyed) {
        return;
      }
      record.binding = record.program.prepareView(record.state.frame.values);
      record.ready = true;
    } catch (error) {
      if (this._sun === record && !this._destroyed) {
        record.error = error;
        this._error = error;
      }
    } finally {
      this._changed();
    }
  }
  /**
   * @private Start one latest requested texture generation; the current ready lunar generation stays alive.
   */
  private _startMoon(): void {
    const configuration = this._configuration!.moon!;
    const state = new LunarViewState(new Ellipsoid(...configuration.radii));
    const texture = new LunarTexture(
      this._backend,
      this._resources,
      configuration.textureUrl ?? moonTextureUrl
    );
    const controller = new AbortController();
    // Lunar material borrows the image only after its real native upload completes.
    const record: LunarRecord = {
      key: this._moonKey,
      state,
      texture,
      controller,
      program: undefined,
      binding: undefined,
      ready: false,
      outside: true,
      dependencies: _dependencies(),
    };
    this._moonPending = record;
    this._configureMoon(record);
    this._moonWork = this._prepareMoon(record).finally(() => {
      this._moonWork = undefined;
      this._sync();
    });
  }
  /**
   * @private Fetch/decode/upload using the existing Resource Worker, then prepare the actual native lunar consumer.
   */
  private async _prepareMoon(record: LunarRecord): Promise<void> {
    try {
      await record.texture.prepare();
      if (this._moonPending !== record || this._destroyed) {
        return;
      }
      const program = new CelestialBodyResources(this._backend, {
        kind: 'moon',
        format: 'rgba16float',
        texture: record.texture,
        signal: record.controller.signal,
      });
      record.program = program;
      await program.prepare();
      if (this._moonPending !== record || this._destroyed) {
        return;
      }
      record.binding = program.prepareView(record.state.frame);
      record.ready = true;
    } catch (error) {
      if (this._moonPending === record && !this._destroyed) {
        this._moonPending = undefined;
        this._moonFailureKey = record.key;
        this._error = error;
        this._releaseMoon(record);
      }
    } finally {
      this._changed();
    }
  }
  /**
   * @private Apply original independent solar pre-exposure when configuration changes, retaining all uniform arrays.
   */
  private _configureSun(record: SolarRecord | undefined): void {
    if (record === undefined) {
      return;
    }
    record.state.configureStorage(this._sunScale);
    record.state.configureScale(this._configuration!.sun!.scale);
    record.dependencies.configuration = -1;
  }
  /**
   * @private An old image retained during URL/radii replacement still uses its own physical radii and current requested light/display semantics.
   */
  private _configureMoon(record: LunarRecord | undefined): void {
    if (record === undefined) {
      return;
    }
    const configuration = this._configuration!;
    const light = configuration.moon?.onlySunLighting === false ? this._light : undefined;
    this._moonScale = getScenePreExposure(
      configuration.naturalLighting.exposureEV100,
      record.state.getMaximumLuminance(light)
    );
    this._moonExposure = getDisplayExposureMultiplier(
      configuration.naturalLighting.exposureEV100,
      this._moonScale
    );
    record.state.configureStorage(this._moonScale, light);
    record.state.configureScale(configuration.moon?.scale ?? 1);
    record.dependencies.configuration = -1;
  }
  /**
   * @private Numeric revisions/actual globe identity replace per-frame camera snapshots and serialized keys.
   */
  private _changedInputs(
    dependencies: Dependencies,
    view: FrameView,
    celestial: NaturalCelestialState,
    earth: Ellipsoid | undefined
  ): boolean {
    if (
      dependencies.view === view.viewRevision &&
      dependencies.projection === view.projectionRevision &&
      dependencies.celestial === celestial.revision &&
      dependencies.configuration === this._revision &&
      dependencies.earth === earth
    ) {
      return false;
    }
    dependencies.view = view.viewRevision;
    dependencies.projection = view.projectionRevision;
    dependencies.celestial = celestial.revision;
    dependencies.configuration = this._revision;
    dependencies.earth = earth;
    return true;
  }
  /**
   * @private Program cleanup remains repeatable because an awaited native handle can arrive after cancellation.
   */
  private _releaseSun(record: SolarRecord): void {
    record.program.destroy();
    record.state.destroy();
  }
  /**
   * @private Retire consumer bindings before their lunar texture and cancel its actual pending subscription.
   */
  private _releaseMoon(record: LunarRecord): void {
    record.controller.abort();
    record.program?.destroy();
    record.state.destroy();
    record.texture.destroy();
  }
}
/**
 * @private One retained set of actual numeric dependency identities per prepared program.
 */
function _dependencies(): Dependencies {
  return { view: -1, projection: -1, celestial: -1, configuration: -1, earth: undefined };
}
