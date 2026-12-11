import type { BoundingSphere, CullingVolume } from '@cesium/core';
import type { IndexedDraw } from '../../../gpu/IndexedDraw.js';
import type { Camera } from '../../../scene/Camera.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { NativeRootPrimitive } from '../NativeRootPrimitive.js';
import type { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import type { MzttViewDetail } from './MzttViewDetail.js';
import type { MzttGpuRootRaster } from './MzttGpuRootRaster.js';

export interface ResidentTile {
  /** One set of draw consumers per placement, all borrowing the same geometry. */
  readonly placements: readonly (readonly (NativeRootPrimitive | undefined)[])[];
  readonly view?: ModelViewUniforms;
  readonly pickIndexed?: (
    pick: import('../../picking/PickPass.js').PickDraws,
    submitted: ReadonlySet<IndexedDraw>,
    resolve: import('./MzttPick.js').ResolveMztt
  ) => void;
  readonly raster?: MzttGpuRootRaster | undefined;
  readonly glass?: readonly NativeRootPrimitive[];
  readonly detail?: MzttViewDetail;
  readonly clusteredGlass?: boolean;
  readonly glassBounds?: BoundingSphere;
  readonly unified?: true;
  setVisible?(visible: boolean): void;
  destroy(): void | Promise<void>;
}

/** Scene Worker owner for a single geometry identity shared by fixed world-space placements. */
export class TileGpuResidency {
  private readonly _visible: number[] = [];
  private readonly _draws: IndexedDraw[] = [];
  private _frameResident: ResidentTile | undefined;
  private _glassCount = 0;
  private _view = -1;
  private _projection = -1;
  private _volume: CullingVolume | undefined;
  private _resident: ResidentTile | undefined;
  private _job: Promise<void> | undefined;
  private _retiring: Promise<void> | undefined;
  private _generation: AbortController | undefined;
  private _adoptions = 0;
  private _retirements = 0;
  private _canceled = 0;
  private _outsideSinceMs = -1;

  constructor(
    private readonly _bounds: readonly BoundingSphere[],
    private readonly _install: (signal: AbortSignal) => Promise<ResidentTile>,
    private readonly _onError: (error: unknown) => void,
    private readonly _retireDelayMs: number | (() => number) = 0,
    private readonly _now: () => number = () => performance.now()
  ) {}

  get diagnostics() {
    return {
      visible: this._visible.length,
      installing: this._job !== undefined,
      resident: this._resident !== undefined,
      adoptions: this._adoptions,
      retirements: this._retirements,
      canceled: this._canceled,
    };
  }

  get resident(): ResidentTile | undefined {
    return this._resident;
  }

  get frameResident(): ResidentTile | undefined {
    return this._frameResident;
  }

  get drawableCount(): number {
    return (
      this._draws.length +
      this._glassCount +
      (this.frameResident?.raster?.drawCount ?? 0) +
      (this.frameResident?.detail?.gpuDrawCount ?? 0)
    );
  }

  hide(): void {
    this._view = -1;
    this._visible.length = 0;
    this._draws.length = 0;
    this._frameResident = undefined;
    this._glassCount = 0;
    this._outsideSinceMs = -1;
    this._retire();
  }

  /** The frame provider runs before the encoder borrows drawing resources. */
  prepareFrame(camera: Camera, view: FrameView, glassCommands?: IndexedDraw[]): readonly IndexedDraw[] {
    const base = camera.frameView;
    const cameraChanged = base.viewRevision !== this._view || base.projectionRevision !== this._projection;
    const retireDelayMs =
      typeof this._retireDelayMs === 'function' ? this._retireDelayMs() : this._retireDelayMs;
    const now = retireDelayMs > 0 ? this._now() : 0;
    if (cameraChanged) {
      this._view = base.viewRevision;
      this._projection = base.projectionRevision;
      this._visible.length = 0;
      const volume = camera.frustum.computeCullingVolume(camera.positionWC, camera.directionWC, camera.upWC);
      this._volume = volume;
      for (let index = 0; index < this._bounds.length; index++) {
        if (volume.computeVisibility(this._bounds[index]!) !== -1) {
          this._visible.push(index);
        }
      }
      if (this._visible.length === 0) {
        this._draws.length = 0;
        if (retireDelayMs <= 0) {
          this._retire();
        } else {
          if (this._outsideSinceMs < 0) {
            this._outsideSinceMs = now;
          }
          this._resident?.setVisible?.(false);
        }
      } else {
        this._outsideSinceMs = -1;
        this._resident?.setVisible?.(true);
      }
    }
    if (
      this._visible.length === 0 &&
      this._outsideSinceMs >= 0 &&
      retireDelayMs > 0 &&
      now - this._outsideSinceMs >= retireDelayMs
    ) {
      this._outsideSinceMs = -1;
      this._retire();
    }

    this._draws.length = 0;
    this._frameResident = this._visible.length === 0 ? undefined : this._resident;
    this._glassCount = 0;
    if (this._visible.length === 0) {
      return this._draws;
    }
    if (this._resident === undefined) {
      if (this._job === undefined && this._retiring === undefined) {
        this._beginInstallation();
      }
      return this._draws;
    }
    if (this._resident.unified) {
      if (this._resident.glass !== undefined && this._resident.glass.length > 0) {
        const glass = glassCommands ?? this._draws;
        const start = glass.length;
        for (const primitive of this._resident.glass) {
          for (const command of primitive.prepareFrame(camera, view)) {
            glass.push(command);
          }
        }
        if (glassCommands) {
          this._glassCount = glass.length - start;
        }
      }
      return this._draws;
    }
    this._resident.view?.prepareFrame(view);
    this._resident.raster?.prepareFrustum(cameraChanged);
    const detail = this._resident.detail;
    // A stationary view can gain a complete refinement group between submissions.
    detail?.prepare(camera, this._volume!);
    if (this._resident.raster !== undefined) {
      detail?.appendRasterDetails(camera, view, this._draws);
      const glass = glassCommands ?? this._draws;
      const start = glass.length;
      for (const primitive of this._resident.glass!) {
        for (const command of primitive.prepareFrame(camera, view)) {
          glass.push(command);
        }
      }
      if (glassCommands) {
        this._glassCount = glass.length - start;
      }
      return this._draws;
    }
    for (const index of this._visible) {
      const placement = this._resident.placements[index]!;
      for (let component = 0; component < placement.length; component++) {
        const draws =
          detail?.drawComponent(component, camera, view) ?? placement[component]!.prepareFrame(camera, view);
        for (const draw of draws) {
          this._draws.push(draw);
        }
      }
    }
    return this._draws;
  }

  /** End frame-provider ownership first, then allow a canceled installer to unwind its GPU leases. */
  async destroy(): Promise<void> {
    this.hide();
    await this._job;
    await this._retiring;
  }

  private _retire(): void {
    if (this._generation !== undefined) {
      this._generation.abort();
      this._generation = undefined;
      this._canceled++;
    }
    const resident = this._resident;
    if (resident !== undefined) {
      this._resident = undefined;
      const completion = resident.destroy();
      if (completion !== undefined) {
        this._retiring = completion.catch(this._onError).finally(() => {
          this._retiring = undefined;
        });
      }
      this._retirements++;
    }
  }

  private _beginInstallation(): void {
    const owner = new AbortController();
    this._generation = owner;
    this._job = this._install(owner.signal)
      .then((tile) => {
        if (owner.signal.aborted) {
          return tile.destroy();
        }
        this._resident = tile;
        this._adoptions++;
        if (this._visible.length === 0) {
          tile.setVisible?.(false);
        }
      })
      .catch((error: unknown) => {
        if (!owner.signal.aborted || error !== owner.signal.reason) {
          // Stop frame-driven retries for a real failure until the next visibility transition.
          this._visible.length = 0;
          this._onError(error);
        }
      })
      .finally(() => {
        this._generation = undefined;
        this._job = undefined;
      });
  }
}
