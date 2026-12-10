import { waitForRenderPreparations } from './waitForRenderPreparations.js';
import type { ModelCollection } from '../features/model/ModelCollection.js';
import type { GlobeSurface } from '../features/globe/GlobeSurface.js';
import type { ImageryLayerCollection } from '../features/imagery/ImageryLayerCollection.js';
import type { PreparedImageryColor } from '../globe/imagery/ImagerySurfaceDraw.js';
import type { SurfaceColorFormat } from './contracts/SurfaceColor.js';
import type { GlobeLightingUniforms } from '../features/environment/lighting/GlobeLightingUniforms.js';
import type { TemporalGeometry } from '../features/temporalReconstruction/TemporalGeometry.js';

/** A configuration/extent record owns one complete surface contract, including actual late imagery-owner preparation. */
export class PreparedSurfaceColor {
  imagery: ImageryLayerCollection | undefined;
  imageColor: PreparedImageryColor | undefined;
  imageWork: Promise<void> | undefined;
  imageError: unknown;
  closed = false;
  /**
   * @internal
   * @param format Exact surface interpretation: presentation, Cesium HDR, or UE unit-linear HDR.
   * @param gamma Positive admitted Cesium sample gamma; absent for compatibility or the fixed UE sRGB decoder.
   */
  constructor(
    readonly format: SurfaceColorFormat,
    public gamma: number | undefined,
    readonly lighting: GlobeLightingUniforms | undefined = undefined,
    public modelScale = 1,
    readonly signal: AbortSignal | undefined = undefined,
    /** This record publishes only the motion/depth surface. An AA-off record prepares its own single target. */
    readonly temporalOnly = false
  ) {}
}

/** One Scene's local geometry color contracts. This owner does no rendering, source reload, frame scheduling or parameter validation. */
export class SurfaceColorState {
  private readonly _plans = new Set<PreparedSurfaceColor>();
  private _current: PreparedSurfaceColor | undefined;
  private _imagery: ImageryLayerCollection | undefined;
  private _closed = false;
  private readonly _temporalOwners = new Map<TemporalGeometry, Promise<void>>();
  private _temporal: TemporalGeometry | undefined;
  /**
   * @param models Existing Scene model owner.
   * @param _globe Existing native/fill owner, revoked directly on removal.
   */
  constructor(
    private readonly models: ModelCollection,
    private _globe: GlobeSurface | undefined
  ) {}
  /** Prepare all actual geometric dependents without modifying the currently drawable contract.
   * @param format Upcoming real color attachment role.
   * @param gamma Already admitted native Cesium gamma, absent for compatibility or the fixed UE sRGB decoder.
   * @param signal Actual owning environment/resize cancellation.
   * @returns One owned candidate; caller adopts atomically with matching color/composite attachments, then releases it on retirement.
   * @throws Actual pipeline/profile preparation or cancellation, after owned partial/late cleanup.
   */
  async prepare(
    format: SurfaceColorFormat,
    gamma: number | undefined,
    signal: AbortSignal,
    lighting?: GlobeLightingUniforms,
    modelScale = 1,
    temporalOnly = false
  ): Promise<PreparedSurfaceColor> {
    const plan = new PreparedSurfaceColor(format, gamma, lighting, modelScale, signal, temporalOnly);
    this._plans.add(plan);
    if (this._imagery !== undefined) {
      this._startImagery(plan, this._imagery);
    }
    try {
      await waitForRenderPreparations([
        this.models.prepareColorFormat(format),
        this._globe?.prepareColorFormat(format, lighting, temporalOnly),
      ]);
      await this._finishImagery(plan);
      if (this._closed || signal.aborted) {
        throw new DOMException('Surface color preparation cancelled.', 'AbortError');
      }
      return plan;
    } catch (error) {
      this.release(plan);
      throw error;
    }
  }
  /**
   * @param plan Completed current-size token.
   * @returns No value; existing commands change in place before their matching surface pass executes.
   */
  adopt(plan: PreparedSurfaceColor): void {
    this._current = plan;
    this.models.adoptColorFormat(plan.format, plan.modelScale);
    this._globe?.adoptColorFormat(plan.format, plan.lighting, plan.temporalOnly);
    this._imagery?.adoptColor(plan.imageColor);
  }
  /** Attach one real new image collection before its first layer can publish. Current/preparing records follow this actual owner transition.
   * @param imagery New Scene-local collection, or undefined before its real destruction.
   * @returns Native readiness of this attachment's current/prepared contracts; pending new plans independently await their own real image work.
   * @throws Actual profile preparation failure or removal while native work waits.
   */
  async setImagery(imagery: ImageryLayerCollection | undefined): Promise<void> {
    if (this._imagery === imagery) {
      return;
    }
    for (const owner of this._temporalOwners.keys()) {
      this._imagery?.releaseTemporal(owner);
    }
    this._imagery = imagery;
    const waiting: Promise<void>[] = [];
    for (const plan of this._plans) {
      if (plan.imageColor !== undefined) {
        plan.imagery!.releaseColor(plan.imageColor);
      }
      plan.imageColor = undefined;
      plan.imagery = imagery;
      plan.imageError = undefined;
      if (imagery !== undefined) {
        this._startImagery(plan, imagery);
        waiting.push(this._finishImagery(plan));
      }
    }
    if (imagery !== undefined) {
      for (const owner of this._temporalOwners.keys()) {
        waiting.push(imagery.prepareTemporal(owner));
      }
    }
    await waitForRenderPreparations(waiting);
    if (this._closed || this._imagery !== imagery) {
      throw new DOMException('Imagery surface attachment was removed.', 'AbortError');
    }
    imagery?.adoptTemporal(this._temporal);
  }
  /**
   * @param owner Actual unpublished extent's geometry/history.
   * @returns Shared native preparation of every current/late feature reader,without adopting it.
   * @throws Real preparation or owner cancellation after owned rollback by the caller.
   */
  prepareTemporal(owner: TemporalGeometry, plan?: PreparedSurfaceColor): Promise<void> {
    let work = this._temporalOwners.get(owner);
    if (work === undefined) {
      work = this._prepareTemporal(owner, plan);
      this._temporalOwners.set(owner, work);
    }
    return work;
  }
  /**
   * @param owner Fully prepared geometry matching the adopted surface,or undefined for actual Off.
   * @returns No value;switch existing draw readers together before collection.
   */
  adoptTemporal(owner: TemporalGeometry | undefined): void {
    this._temporal = owner;
    this.models.adoptTemporal(owner);
    this._globe?.adoptTemporal(owner);
    this._imagery?.adoptTemporal(owner);
  }
  /**
   * @param owner Retired current/candidate extent.
   * @returns No value;native feature readers retire before their geometry/history parent.
   */
  releaseTemporal(owner: TemporalGeometry): void {
    if (!this._temporalOwners.delete(owner)) {
      return;
    }
    if (this._temporal === owner) {
      this.adoptTemporal(undefined);
    }
    this.models.releaseTemporal(owner);
    this._globe?.releaseTemporal(owner);
    this._imagery?.releaseTemporal(owner);
  }
  /**
   * @param plan Matching already selected native-Cesium color contract.
   * @param gamma New admitted positive gamma.
   * @returns No value; existing or late shared profile data follows the latest actual configuration without per-tile changes.
   */
  setGamma(plan: PreparedSurfaceColor, gamma: number): void {
    plan.gamma = gamma;
    plan.imageColor?.profile!.setGamma(gamma);
  }
  /**
   * @param plan Actual retained color contract.
   * @param scale Admitted model radiance storage scale,not material reflectance or display gamma.
   * @returns No value; current/new model private color vectors follow their actual storage owner.
   */
  setModelScale(plan: PreparedSurfaceColor, scale: number): void {
    if (plan.modelScale === scale) {
      return;
    }
    plan.modelScale = scale;
    if (this._current === plan) {
      this.models.adoptColorFormat(plan.format, scale);
    }
  }
  /**
   * @param globe New real native/fill owner, or undefined at removal.
   * @returns No value; a removed renderer cannot receive future pipeline adoption.
   */
  setGlobe(globe: GlobeSurface | undefined): void {
    if (this._globe !== globe) {
      for (const owner of this._temporalOwners.keys()) {
        this._globe?.releaseTemporal(owner);
      }
    }
    this._globe = globe;
  }
  /**
   * @param plan Unused candidate or unbound previous record.
   * @returns No value; a held native image preparation releases its own late result.
   */
  release(plan: PreparedSurfaceColor): void {
    if (!this._plans.delete(plan)) {
      return;
    }
    plan.closed = true;
    if (plan.imageColor !== undefined) {
      plan.imagery!.releaseColor(plan.imageColor);
    }
    plan.imageColor = undefined;
    if (this._current === plan) {
      this._current = undefined;
    }
  }
  /** Revoke pending records before real renderers are destroyed.
   * @returns No value; no submission or GPU-idle wait.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    this._current = undefined;
    for (const owner of this._temporalOwners.keys()) {
      this.releaseTemporal(owner);
    }
    for (const plan of this._plans) {
      this.release(plan);
    }
    this._imagery = undefined;
    this._globe = undefined;
  }
  /**
   * @private Actual native waits may cross imagery replacement or temporal cancellation;never re-register a retired geometry on a late collection.
   */
  private async _prepareTemporal(owner: TemporalGeometry, plan?: PreparedSurfaceColor): Promise<void> {
    await waitForRenderPreparations([
      this.models.prepareTemporal(owner),
      this._globe?.prepareTemporal(owner, plan),
    ]);
    let imagery: ImageryLayerCollection | undefined;
    do {
      if (this._closed || !this._temporalOwners.has(owner)) {
        throw new DOMException('Temporal surface preparation cancelled.', 'AbortError');
      }
      imagery = this._imagery;
      if (plan !== undefined) {
        await this._finishImagery(plan);
      }
      await imagery?.prepareTemporal(owner, plan?.imageColor);
    } while (imagery !== this._imagery);
    if (this._closed || !this._temporalOwners.has(owner)) {
      throw new DOMException('Temporal surface preparation cancelled.', 'AbortError');
    }
  }
  /**
   * @private Observe each concrete image-owner preparation immediately so retired/replaced work never becomes an unhandled rejection.
   */
  private _startImagery(plan: PreparedSurfaceColor, imagery: ImageryLayerCollection): void {
    plan.imagery = imagery;
    plan.imageError = undefined;
    plan.imageWork = this._prepareImagery(plan, imagery);
  }
  /**
   * @private Native completion may cross collection removal or record retirement; release only the late candidate's own token.
   */
  private async _prepareImagery(plan: PreparedSurfaceColor, imagery: ImageryLayerCollection): Promise<void> {
    try {
      const color = await imagery.prepareColor(
        plan.format,
        plan.gamma,
        plan.signal,
        plan.lighting,
        plan.temporalOnly
      );
      if (plan.closed || plan.imagery !== imagery) {
        imagery.releaseColor(color);
        return;
      }
      plan.imageColor = color;
      if (plan.gamma !== undefined) {
        color.profile!.setGamma(plan.gamma);
      }
      if (this._current === plan) {
        imagery.adoptColor(color);
      }
    } catch (error) {
      if (!plan.closed && plan.imagery === imagery) {
        plan.imageError = error;
      }
    }
  }
  /**
   * @private A new image owner may arrive during a genuine await; await that latest work rather than publishing its predecessor's format.
   */
  private async _finishImagery(plan: PreparedSurfaceColor): Promise<void> {
    let work: Promise<void> | undefined;
    do {
      work = plan.imageWork;
      await work;
    } while (work !== plan.imageWork);
    if (plan.imageError !== undefined) {
      throw plan.imageError;
    }
  }
}
