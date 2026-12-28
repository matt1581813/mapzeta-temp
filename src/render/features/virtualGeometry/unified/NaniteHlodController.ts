import type { BoundingSphere } from '@cesium/core';
import type { NaniteInstanceHandle, NaniteSceneTable } from './NaniteSceneTable.js';

export type HlodCellMode = 'proxy' | 'fine';

export interface HlodCellRegistration {
  readonly cellId: number;
  readonly worldSphere: BoundingSphere;
  readonly switchScreenPixels: number;
  readonly proxyInstanceStart: number;
  readonly proxyInstanceCount: number;
  readonly fineInstanceStart: number;
  readonly fineInstanceCount: number;
}

export interface HlodModelRegistration {
  readonly modelId: number;
  readonly cells: readonly HlodCellRegistration[];
  readonly instances: readonly NaniteInstanceHandle[];
  readonly baseVisible: readonly boolean[];
  readonly baseBlend: readonly boolean[];
  readonly initialVisible: boolean;
  readonly isComponentStyleVisible: (component: number) => boolean;
}

export interface HlodRuntimeStats {
  readonly modelCount: number;
  readonly totalCells: number;
  readonly proxyCells: number;
  readonly fineCells: number;
  readonly proxyInstances: number;
  readonly fineInstances: number;
}

interface InternalHlodCell {
  readonly reg: HlodCellRegistration;
  readonly exitFinePixels: number;
  state: HlodCellMode;
  readonly forcedFineComponents: Set<number>;
  activeGlassCount: number;
}

interface InternalHlodModel {
  readonly modelId: number;
  readonly instances: readonly NaniteInstanceHandle[];
  readonly baseVisible: readonly boolean[];
  readonly baseBlend: readonly boolean[];
  readonly isComponentStyleVisible: (component: number) => boolean;
  readonly cells: readonly InternalHlodCell[];
  /** Lookup from fine component index -> owning cell index (or -1 if outside HLOD). */
  readonly fineToCell: Int32Array;
  visible: boolean;
  modelStyleForcedFine: boolean;
  explodeForcedFine: boolean;
}

const HYSTERESIS_EXIT_RATIO = 0.78;
const CAMERA_INSIDE_RADIUS_FACTOR = 1.15;

/**
 * Camera-driven Spatial Proxy HLOD controller for high-instance MZN models.
 *
 * Each HLOD cell toggles cleanly between its inline coarse proxy instances (zero fine detail
 * page requests at far distance) and its contiguous fine instanced range using screen-pixel
 * hysteresis, automatically promoting to fine mode whenever explode, custom transforms, or
 * per-component style/hide/destruction overrides target the cell.
 */
export class NaniteHlodController {
  private readonly _models = new Map<number, InternalHlodModel>();
  private _visibleGlassCount = 0;
  private _dirty = false;
  private _globalExplodeActive = false;
  private _globalExplodeModelIds: readonly number[] | undefined;

  constructor(private readonly _scene: NaniteSceneTable) {}

  get hasModels(): boolean {
    return this._models.size > 0;
  }

  get dirty(): boolean {
    return this._dirty;
  }

  /** Total currently visible base glass instances owned by HLOD-managed cells (proxy or fine). */
  get visibleGlassCount(): number {
    return this._visibleGlassCount;
  }

  /** Register an MZN model carrying `hlodCells` (cells start in `'proxy'` unless explode is active). */
  registerModel(reg: HlodModelRegistration): void {
    this.unregisterModel(reg.modelId);
    if (reg.cells.length === 0) {
      return;
    }

    const fineToCell = new Int32Array(reg.instances.length);
    fineToCell.fill(-1);
    const cells: InternalHlodCell[] = [];
    for (let ci = 0; ci < reg.cells.length; ci++) {
      const c = reg.cells[ci]!;
      const fineEnd = Math.min(reg.instances.length, c.fineInstanceStart + c.fineInstanceCount);
      for (let i = c.fineInstanceStart; i < fineEnd; i++) {
        fineToCell[i] = ci;
      }
      cells.push({
        reg: c,
        exitFinePixels: c.switchScreenPixels * HYSTERESIS_EXIT_RATIO,
        state: 'proxy',
        forcedFineComponents: new Set(),
        activeGlassCount: 0,
      });
    }

    const explodeCovers =
      this._globalExplodeActive &&
      (this._globalExplodeModelIds === undefined || this._globalExplodeModelIds.includes(reg.modelId));

    const model: InternalHlodModel = {
      modelId: reg.modelId,
      instances: reg.instances,
      baseVisible: reg.baseVisible,
      baseBlend: reg.baseBlend,
      isComponentStyleVisible: reg.isComponentStyleVisible,
      cells,
      fineToCell,
      visible: reg.initialVisible,
      modelStyleForcedFine: false,
      explodeForcedFine: explodeCovers,
    };

    for (const cell of model.cells) {
      if (explodeCovers) {
        cell.state = 'fine';
      }
      this._applyCellVisibility(model, cell);
    }

    this._models.set(reg.modelId, model);
    this._dirty = true;
  }

  /** Unregister a destroyed MZN model and release its glass count contribution. */
  unregisterModel(modelId: number): void {
    const model = this._models.get(modelId);
    if (model === undefined) {
      return;
    }
    for (const cell of model.cells) {
      this._visibleGlassCount = Math.max(0, this._visibleGlassCount - cell.activeGlassCount);
      cell.activeGlassCount = 0;
    }
    this._models.delete(modelId);
  }

  /** Synchronize HLOD visibility when a model's top-level `setVisible` changes. */
  setModelVisible(modelId: number, visible: boolean): boolean {
    const model = this._models.get(modelId);
    if (model === undefined || model.visible === visible) {
      return false;
    }
    model.visible = visible;
    for (const cell of model.cells) {
      this._applyCellVisibility(model, cell);
    }
    this._dirty = true;
    return true;
  }

  /**
   * Return whether a fine component is currently allowed visible by HLOD (`true` if not HLOD-managed
   * or if its owning cell is in `'fine'` state).
   */
  isFineComponentVisible(modelId: number, component: number): boolean {
    const model = this._models.get(modelId);
    if (model === undefined || component < 0 || component >= model.fineToCell.length) {
      return true;
    }
    const ci = model.fineToCell[component]!;
    if (ci < 0) {
      return true;
    }
    return model.cells[ci]!.state === 'fine';
  }

  /**
   * Lock or release a fine component's HLOD cell in `'fine'` mode when a style, hide, outline,
   * or destruction override activates or clears on that component.
   */
  setComponentForcedFine(modelId: number, component: number, forced: boolean): boolean {
    const model = this._models.get(modelId);
    if (model === undefined || component < 0 || component >= model.fineToCell.length) {
      return false;
    }
    const ci = model.fineToCell[component]!;
    if (ci < 0) {
      return false;
    }
    const cell = model.cells[ci]!;
    if (forced) {
      const had = cell.forcedFineComponents.has(component);
      cell.forcedFineComponents.add(component);
      if (cell.state !== 'fine') {
        cell.state = 'fine';
        this._applyCellVisibility(model, cell);
        return true;
      }
      return !had ? false : false;
    }
    if (!cell.forcedFineComponents.delete(component)) {
      return false;
    }
    if (cell.forcedFineComponents.size === 0 && !model.explodeForcedFine && !model.modelStyleForcedFine) {
      this._dirty = true;
    }
    return false;
  }

  /** Lock or release all HLOD cells of one model in `'fine'` mode when a model-level style patch is set. */
  setModelStyleForcedFine(modelId: number, forced: boolean): boolean {
    const model = this._models.get(modelId);
    if (model === undefined || model.modelStyleForcedFine === forced) {
      return false;
    }
    model.modelStyleForcedFine = forced;
    let changed = false;
    if (forced) {
      for (const cell of model.cells) {
        if (cell.state !== 'fine') {
          cell.state = 'fine';
          this._applyCellVisibility(model, cell);
          changed = true;
        }
      }
    } else {
      this._dirty = true;
    }
    return changed;
  }

  /**
   * Force all HLOD models covered by global explode / custom FeatureTransformProgram into `'fine'`
   * mode immediately so GPU instance explode and picking operate on real fine components.
   */
  setExplodeForcedFine(active: boolean, modelIds?: readonly number[]): boolean {
    this._globalExplodeActive = active;
    this._globalExplodeModelIds = active ? modelIds : undefined;
    let changed = false;
    for (const model of this._models.values()) {
      const covers = active && (modelIds === undefined || modelIds.includes(model.modelId));
      if (model.explodeForcedFine === covers) {
        continue;
      }
      model.explodeForcedFine = covers;
      if (covers) {
        for (const cell of model.cells) {
          if (cell.state !== 'fine') {
            cell.state = 'fine';
            this._applyCellVisibility(model, cell);
            changed = true;
          }
        }
      } else {
        this._dirty = true;
      }
    }
    return changed;
  }

  /**
   * Evaluate screen-space cell diameter against hysteresis thresholds and flip Proxy <-> Fine
   * instances in `NaniteSceneTable`. Returns true when any cell changed state.
   */
  update(
    cameraPosWC: { readonly x: number; readonly y: number; readonly z: number },
    projectionY: number,
    physicalHeight: number,
    isOrtho: boolean
  ): boolean {
    this._dirty = false;
    if (this._models.size === 0) {
      return false;
    }
    const projScale = Math.abs(projectionY) * Math.max(1, physicalHeight);
    let anyChanged = false;

    for (const model of this._models.values()) {
      if (!model.visible) {
        continue;
      }
      for (const cell of model.cells) {
        const forcedFine =
          model.explodeForcedFine ||
          model.modelStyleForcedFine ||
          cell.forcedFineComponents.size > 0;

        let desired: HlodCellMode = cell.state;
        if (forcedFine) {
          desired = 'fine';
        } else {
          const sphere = cell.reg.worldSphere;
          const r = sphere.radius;
          let diameterPx: number;
          if (isOrtho) {
            diameterPx = r * projScale;
          } else {
            const dx = sphere.center.x - cameraPosWC.x;
            const dy = sphere.center.y - cameraPosWC.y;
            const dz = sphere.center.z - cameraPosWC.z;
            const dist = Math.hypot(dx, dy, dz);
            if (dist <= r * CAMERA_INSIDE_RADIUS_FACTOR) {
              diameterPx = Number.POSITIVE_INFINITY;
            } else {
              diameterPx = (r * projScale) / dist;
            }
          }

          if (cell.state === 'proxy') {
            if (diameterPx >= cell.reg.switchScreenPixels) {
              desired = 'fine';
            }
          } else if (diameterPx <= cell.exitFinePixels) {
            desired = 'proxy';
          }
        }

        if (desired !== cell.state) {
          cell.state = desired;
          this._applyCellVisibility(model, cell);
          anyChanged = true;
        }
      }
    }

    return anyChanged;
  }

  inspectStats(): HlodRuntimeStats {
    let totalCells = 0;
    let proxyCells = 0;
    let fineCells = 0;
    let proxyInstances = 0;
    let fineInstances = 0;
    for (const model of this._models.values()) {
      for (const cell of model.cells) {
        totalCells++;
        if (cell.state === 'proxy') {
          proxyCells++;
          proxyInstances += cell.reg.proxyInstanceCount;
        } else {
          fineCells++;
          fineInstances += cell.reg.fineInstanceCount;
        }
      }
    }
    return {
      modelCount: this._models.size,
      totalCells,
      proxyCells,
      fineCells,
      proxyInstances,
      fineInstances,
    };
  }

  clear(): void {
    this._models.clear();
    this._visibleGlassCount = 0;
    this._dirty = false;
  }

  private _applyCellVisibility(model: InternalHlodModel, cell: InternalHlodCell): void {
    const showProxy = model.visible && cell.state === 'proxy';
    const showFine = model.visible && cell.state === 'fine';
    let nextGlass = 0;

    const pStart = cell.reg.proxyInstanceStart;
    const pEnd = Math.min(model.instances.length, pStart + cell.reg.proxyInstanceCount);
    for (let i = pStart; i < pEnd; i++) {
      this._scene.setInstanceVisible(model.instances[i]!, showProxy);
      if (showProxy && model.baseBlend[i]) {
        nextGlass++;
      }
    }

    const fStart = cell.reg.fineInstanceStart;
    const fEnd = Math.min(model.instances.length, fStart + cell.reg.fineInstanceCount);
    for (let i = fStart; i < fEnd; i++) {
      const vis = showFine && model.baseVisible[i]! && model.isComponentStyleVisible(i);
      this._scene.setInstanceVisible(model.instances[i]!, vis);
      if (vis && model.baseBlend[i]) {
        nextGlass++;
      }
    }

    if (nextGlass !== cell.activeGlassCount) {
      this._visibleGlassCount = Math.max(0, this._visibleGlassCount + (nextGlass - cell.activeGlassCount));
      cell.activeGlassCount = nextGlass;
    }
  }
}
