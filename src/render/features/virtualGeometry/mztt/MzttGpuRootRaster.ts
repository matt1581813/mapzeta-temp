import { pickRaster, type PickPlacement, type ResolveMztt } from './MzttPick.js';
import type { PickDraws } from '../../picking/PickPass.js';
import type { NaniteCullPhase, NaniteSurfacePhase } from '../../../pipeline/contracts/SceneGeometryWork.js';
import type { NaniteDrawStatistics } from '../NaniteDrawStatistics.js';
import type { OcclusionPass } from '../../occlusion/OcclusionPass.js';
import type { NativeGlassOit } from '../NativeGlassOit.js';
import { Matrix3, Matrix4 } from '@cesium/core';
import type { GpuBufferPool } from '../../../gpu/buffers/GpuBufferPool.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { encodePositionHighLow } from '../../../gpu/coordinates/encodePositionHighLow.js';
import type { ModelViewUniforms } from '../../model/ModelViewUniforms.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import type { NativeGeometryBank } from '../NativeGeometryBank.js';
import type { NativeGeometryPool } from '../NativeGeometryPool.js';
import { NativeGpuClusterRaster } from '../NativeGpuClusterRaster.js';
import type { NativeClusterListRange } from '../NativeGpuClusterRaster.js';
import type { NativeGpuRootCoverage } from '../NativeGpuLodBatch.js';
import type { TileComponent } from './installTile.js';

/** One resident tile's immutable authored root cut. Fine draws suppress only their own coverage. */
export class MzttGpuRootRaster {
  private _dirty = true;
  private _encoded = false;
  private _colorScale = 1;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _view: ModelViewUniforms,
    private readonly _raster: NativeGpuClusterRaster,
    private readonly _lists: GPUBuffer,
    private readonly _words: Uint32Array<ArrayBuffer>,
    private readonly _pickPlacements: readonly PickPlacement[],
    private readonly _byComponent: readonly (NativeClusterListRange | undefined)[]
  ) {}

  /** Borrow the installed physical geometry; this owner retires only its drawing metadata. */
  static async create(
    backend: WebGPUBackend,
    view: ModelViewUniforms,
    pool: NativeGeometryPool,
    banks: readonly (NativeGeometryBank | undefined)[],
    cuts: readonly (Uint32Array | undefined)[],
    placements: readonly TileComponent[],
    clusterCount: number,
    indexPool?: GpuBufferPool
  ): Promise<MzttGpuRootRaster> {
    const count = placements.length;
    const words = new Uint32Array(count + clusterCount * 3);
    const ranges: NativeClusterListRange[] = [];
    const byComponent: (NativeClusterListRange | undefined)[] = new Array(count);
    let word = 0;
    for (const [index, placement] of placements.entries()) {
      if (cuts[placement.geometry] === undefined) {
        continue;
      }
      const cut = cuts[placement.geometry]!;
      const address = banks[placement.geometry]!.borrowPageAddress(0)!;
      const clusters = cut.length / 3;
      const range = {
        component: ranges.length,
        listWord: word,
        pageClusterBase: new Uint32Array([0, clusters]),
        rootBank: address.bank,
      };
      ranges.push(range);
      byComponent[index] = range;
      words[word++] = clusters;
      for (let cluster = 0; cluster < clusters; cluster++) {
        words[word++] = cluster;
        words[word++] = address.indexBase + cut[cluster * 3]!;
        words[word++] = cut[cluster * 3 + 1]!;
      }
    }
    const lists = backend.createBufferResource({
      size: words.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: 'MZTT root cluster lists',
    });
    let raster: NativeGpuClusterRaster | undefined;
    let owner: MzttGpuRootRaster | undefined;
    try {
      backend.device.queue.writeBuffer(lists, 0, words);
      raster = await NativeGpuClusterRaster.create(
        backend,
        pool.banks,
        ranges.length,
        clusterCount,
        pool.state.bankCount,
        indexPool,
        placements.some((row) => row.blend && cuts[row.geometry] !== undefined),
        placements.some((row) => !row.blend && cuts[row.geometry] !== undefined)
          ? await backend.prepareOcclusion()
          : undefined,
        ranges.length
      );
      await raster.addRootList(lists, ranges, view);
      const high = [0, 0, 0, 0];
      const low = [0, 0, 0, 0];
      const linear = new Matrix3();
      for (const [index, { matrix, color, doubleSided }] of placements.entries()) {
        const range = byComponent[index];
        if (range !== undefined) {
          encodePositionHighLow(matrix[12]!, matrix[13]!, matrix[14]!, high, low);
          raster.setPlacement(range.component, {
            blend: placements[index]!.blend,
            projection: view.acquireProjection(matrix),
            color,
            anchorHigh: high,
            anchorLow: low,
            mode: doubleSided ? 3 : Matrix3.determinant(Matrix4.getMatrix3(matrix, linear)) < 0 ? 2 : 1,
          });
          if (!placements[index]!.blend) {
            raster.publishPageBoxes(
              range.component,
              0,
              banks[placements[index]!.geometry]!.borrowPageBoxes(0),
              cuts[placements[index]!.geometry]!
            );
          }
        }
      }
      raster.uploadPlacements();
      raster.attachView(view);
      owner = new MzttGpuRootRaster(
        backend,
        view,
        raster,
        lists,
        words,
        placements.flatMap((row, component) =>
          byComponent[component] ? [{ component, bank: banks[row.geometry]! }] : []
        ),
        byComponent
      );
      backend.prepareIndexedDepth(owner);
      return owner;
    } catch (error) {
      if (owner !== undefined) {
        backend.releaseIndexedDepth(owner);
      }
      raster?.destroy();
      backend.releaseBufferResource(lists);
      throw error;
    }
  }

  /** Change coverage at the producer's real detail transition. Other components keep their prior history. */
  setDetailed(component: number, detailed: boolean): void {
    const range = this._byComponent[component]!;
    const word = range.listWord;
    const count = detailed ? 0 : range.pageClusterBase[1]!;
    if (this._words[word] === count) {
      return;
    }
    this._words[word] = count;
    this._backend.device.queue.writeBuffer(this._lists, word * 4, this._words, word, 1);
    this._dirty = true;
  }

  /** Borrow disjoint count words. A detail selection changes them before this tile bins its roots. */
  borrowCoverage(components: readonly number[]): NativeGpuRootCoverage {
    return {
      lists: this._lists,
      ranges: components.map((component) => {
        const range = this._byComponent[component]!;
        return { word: range.listWord, count: range.pageClusterBase[1]! };
      }),
    };
  }

  /** GPU writes are not reflected in the CPU mirror. Revocation must publish the authored count. */
  restoreCoverage(component: number): void {
    const range = this._byComponent[component]!;
    const word = range.listWord;
    this._words[word] = range.pageClusterBase[1]!;
    this._backend.device.queue.writeBuffer(this._lists, word * 4, this._words, word, 1);
    this._dirty = true;
  }

  coverageChanged(): void {
    this._dirty = true;
  }

  prepareFrustum(cameraChanged: boolean): void {
    if (this._raster.rootFrustumChanged(cameraChanged)) {
      this._dirty = true;
    }
  }

  setColorScale(scale: number): void {
    this._colorScale = scale;
    this._raster.setColorScale(scale);
  }

  get colorScale(): number {
    return this._colorScale;
  }

  get drawCount(): number {
    return this._raster.drawCount;
  }

  encode(encoder: GPUCommandEncoder): boolean {
    this._raster.prepareView(this._view);
    if (this._dirty) {
      this._raster.encode(encoder);
      this._encoded = true;
    }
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
    pickRaster(this._raster, pick, this._pickPlacements, resolve);
  }

  encodeSurface(
    pass: GPURenderPassEncoder,
    color: GPUTextureFormat,
    temporal: TemporalGeometry | undefined,
    phase: NaniteSurfacePhase = 'all'
  ): void {
    this._raster.encodeSurface(pass, color, temporal, phase);
  }

  settle(submitted: boolean): void {
    this._raster.settle(submitted);
    if (this._encoded) {
      this._dirty = !submitted;
      this._encoded = false;
    }
  }

  destroy(): void {
    this._backend.releaseIndexedDepth(this);
    this._raster.destroy();
    this._backend.releaseBufferResource(this._lists);
  }
}
