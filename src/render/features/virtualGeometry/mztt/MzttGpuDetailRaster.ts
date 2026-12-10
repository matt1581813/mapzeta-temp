import { pickRaster, type ResolveMztt } from './MzttPick.js';
import type { PickDraws } from '../../picking/PickPass.js';
import type { NaniteCullPhase, NaniteSurfacePhase } from '../../../pipeline/contracts/SceneGeometryWork.js';
import type { NaniteDrawStatistics } from '../NaniteDrawStatistics.js';
import type { OcclusionPass } from '../../occlusion/OcclusionPass.js';
import type { NativeGlassOit } from '../NativeGlassOit.js';
import type { GpuBufferPool } from '../../../gpu/buffers/GpuBufferPool.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { Camera } from '../../../scene/Camera.js';
import type { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import type { NativeGeometryBank } from '../NativeGeometryBank.js';
import type { NativeGeometryPool } from '../NativeGeometryPool.js';
import type { NativeGeometrySet } from '../NativeGeometrySet.js';
import { NativeGpuClusterRaster } from '../NativeGpuClusterRaster.js';
import { NativeGpuLodBatch } from '../NativeGpuLodBatch.js';
import type { NativeGpuLodProgram } from '../NativeGpuLodBatch.js';
import { prepareHandoffTopology } from '../prepareNativeGpuLodBatch.js';
import { NativeGpuLodFeedback } from '../NativeGpuLodFeedback.js';
import type { MzttGpuRootRaster } from './MzttGpuRootRaster.js';

export interface MzttGpuDetailInput {
  readonly component: number;
  readonly set: NativeGeometrySet;
  readonly bank: NativeGeometryBank;
}

/** A tile publishes fixed storage ranges for an admitted cohort. Each component can then retire independently. */
export class MzttGpuDetailRaster {
  private _dirty = true;
  private _encoded = false;
  private readonly _live: Uint8Array;
  private readonly _fineClusters: Uint32Array;
  private _size: number;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _root: MzttGpuRootRaster,
    private readonly _view: ModelViewUniforms,
    private readonly _inputs: readonly MzttGpuDetailInput[],
    private readonly _selection: NativeGpuLodBatch,
    private readonly _raster: NativeGpuClusterRaster,
    private readonly _feedback: NativeGpuLodFeedback,
    private readonly _program: NativeGpuLodProgram,
    live: Uint8Array,
    fineClusters: Uint32Array
  ) {
    this._live = live;
    this._fineClusters = fineClusters;
    this._size = _inputs.length;
  }

  /** Prepare beside the CPU renderer. The tile publishes only if every borrowed set is still current. */
  static async create(
    backend: WebGPUBackend,
    root: MzttGpuRootRaster,
    view: ModelViewUniforms,
    pool: NativeGeometryPool,
    inputs: readonly MzttGpuDetailInput[],
    indexPool: GpuBufferPool
  ): Promise<MzttGpuDetailRaster | undefined> {
    const capacity = inputs.reduce((sum, { set }) => sum + set.lod.selected.length, 0);
    if (!NativeGpuClusterRaster.supports(backend.device, inputs.length, capacity)) {
      return undefined;
    }
    const placements = inputs.map(({ set }) => set.surface.borrowClusterPlacement());
    const entries = inputs.map(({ set, bank }, index) => ({
      directory: bank.directory,
      modelMatrix: placements[index]!.world,
      options: { maximumPixelsPerEdge: set.lod.maximumPixelsPerEdge, hysteresis: set.lod.hysteresis },
      geometryPreparation: set.lod.borrowPreparedData(),
      installedRoot: bank.borrowPageAddress(0)!,
    }));
    const coverage = root.borrowCoverage(inputs.map(({ component }) => component));
    const program = await NativeGpuLodBatch.prepareProgram(backend, 'cluster-list', true, true);
    let selection: NativeGpuLodBatch | undefined;
    let raster: NativeGpuClusterRaster | undefined;
    try {
      const topology = await prepareHandoffTopology(entries, backend.device.limits, program.output);
      selection = await NativeGpuLodBatch.create(backend, entries, program, coverage, topology);
      raster = await NativeGpuClusterRaster.create(
        backend,
        pool.banks,
        inputs.length,
        capacity,
        pool.state.bankCount,
        indexPool,
        placements.some((placement) => placement.blend),
        placements.some((row) => !row.blend) ? await backend.prepareOcclusion() : undefined,
        inputs.reduce((sum, row) => sum + row.bank.directory.pages.length, 0)
      );
      await raster.addSelection(
        selection,
        inputs.map((_, index) => index)
      );
      for (let index = 0; index < inputs.length; index++) {
        raster.setPlacement(index, placements[index]!);
      }
      raster.uploadPlacements();
      raster.attachView(view);
      const live = new Uint8Array(inputs.length).fill(1);
      const fineClusters = new Uint32Array(inputs.length);
      const feedback = NativeGpuLodFeedback.create(
        backend,
        selection,
        raster,
        inputs.map(({ set }, index) => (pages, triangles, serial, clusters) => {
          if (live[index] !== 0) {
            fineClusters[index] = clusters;
            set.applyGpuDemand(pages, triangles, serial);
          }
        })
      );
      return new MzttGpuDetailRaster(
        backend,
        root,
        view,
        inputs,
        selection,
        raster,
        feedback,
        program,
        live,
        fineClusters
      );
    } catch (error) {
      raster?.destroy();
      selection?.destroy();
      program.destroy();
      const reason =
        error instanceof RangeError ? (error.cause as { reason?: string } | undefined)?.reason : undefined;
      if (
        reason === 'metadata-exhausted' ||
        reason === 'budget-exhausted' ||
        reason === 'request-too-large'
      ) {
        return undefined;
      }
      throw error;
    }
  }

  publish(): void {
    this._raster.setColorScale(this._root.colorScale);
    for (const [index, { bank, set }] of this._inputs.entries()) {
      const cut = set.borrowAcceptedCpuCut();
      if (cut !== undefined) {
        this._selection.seedCut(index, cut);
      }
      this._fineClusters[index] = set.lod.selectedDetailClusters;
      this._raster.publishPageBoxes(index, 0, bank.borrowPageBoxes(0));
      set.attachGpuSelection((page, ready) => {
        if (ready) {
          const address = bank.borrowPageAddress(page)!;
          this._selection.setPageAddress(index, page, address.indexBase);
          this._raster.setPageBank(index, page, address.bank);
          this._raster.publishPageBoxes(index, page, bank.borrowPageBoxes(page));
        } else {
          this._raster.retirePageBoxes(index, page);
        }
        this._selection.setPageReady(index, page, ready);
      }, true);
    }
  }

  /** Synchronous revocation runs before the set can release physical geometry or receive old feedback. */
  retire(index: number, restoreRoot: boolean): void {
    this._live[index] = 0;
    this._fineClusters[index] = 0;
    this._size--;
    if (this._size !== 0 && restoreRoot) {
      this._selection.retireRootReplacement(index);
      this._dirty = true;
    }
    if (restoreRoot) {
      this._root.restoreCoverage(this._inputs[index]!.component);
    }
  }

  get size(): number {
    return this._size;
  }

  get drawCount(): number {
    return this._raster.drawCount;
  }

  fineClusters(index: number): number {
    return this._fineClusters[index]!;
  }

  setColorScale(scale: number): void {
    this._raster.setColorScale(scale);
  }

  prepareFrame(camera: Camera): void {
    if (this._feedback.failure !== undefined) {
      throw this._feedback.failure;
    }
    this._selection.prepareFrame(camera, this._backend.height);
  }

  encode(encoder: GPUCommandEncoder): boolean {
    if (this._selection.needsEncode) {
      this._selection.encode(encoder);
      this._root.coverageChanged();
      this._dirty = true;
    }
    this._raster.prepareView(this._view);
    if (this._dirty) {
      this._raster.encode(encoder);
      this._feedback.request();
      this._encoded = true;
    }
    this._feedback.encode(encoder);
    return this._encoded;
  }

  recordDrawNumbers(pass: GPUComputePassEncoder, stats: NaniteDrawStatistics): void {
    this._raster.recordDrawNumbers(pass, stats);
  }
  get hasClusterOcclusion(): boolean {
    return this._raster.hasClusterOcclusion;
  }
  filterOpaqueClusters(pass: GPUComputePassEncoder, stage: OcclusionPass, phase: NaniteCullPhase): void {
    this._raster.filterOpaqueClusters(pass, stage, phase);
  }

  maskGlass(pass: GPUComputePassEncoder, stage: OcclusionPass, bound: Float32Array<ArrayBuffer>): void {
    this._raster.maskGlass(pass, stage, bound);
  }

  encodeGlass(pass: GPURenderPassEncoder, stage: NativeGlassOit): void {
    this._raster.encodeGlass(pass, stage);
  }

  encodePick(pick: PickDraws, resolve: ResolveMztt): void {
    pickRaster(this._raster, pick, this._inputs, resolve);
  }

  encodeSurface(
    pass: GPURenderPassEncoder,
    format: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: NaniteSurfacePhase = 'all'
  ): void {
    this._raster.encodeSurface(pass, format, temporal, phase);
  }

  settle(submitted: boolean): void {
    this._raster.settle(submitted);
    this._feedback.settle(submitted);
    if (this._encoded) {
      this._dirty = !submitted;
      this._encoded = false;
    }
  }

  destroy(): Promise<void> {
    const close = this._feedback.destroy();
    this._raster.destroy();
    this._selection.destroy();
    this._program.destroy();
    return close;
  }
}
