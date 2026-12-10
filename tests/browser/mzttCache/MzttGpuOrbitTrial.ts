import type { FrameView } from '../../../src/render/pipeline/contracts/FrameView.js';
import type { Camera } from '../../../src/render/scene/Camera.js';
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { IndexedDraw } from '../../../src/render/gpu/IndexedDraw.js';
import type { SceneGeometryWork } from '../../../src/render/pipeline/contracts/SceneGeometryWork.js';
import { ModelCollection } from '../../../src/render/features/model/ModelCollection.js';
import { ModelViewUniforms } from '../../../src/render/features/model/ModelViewUniforms.js';
import { NativeGeometrySet } from '../../../src/render/features/virtualGeometry/NativeGeometrySet.js';
import type { NativeGeometryBank } from '../../../src/render/features/virtualGeometry/NativeGeometryBank.js';
import { NativeGpuClusterRaster } from '../../../src/render/features/virtualGeometry/NativeGpuClusterRaster.js';
import { NativeGpuLodBatch } from '../../../src/render/features/virtualGeometry/NativeGpuLodBatch.js';
import { NativeGpuLodFeedback } from '../../../src/render/features/virtualGeometry/NativeGpuLodFeedback.js';
import { TileGpuResidency } from '../../../src/render/features/virtualGeometry/mztt/TileGpuResidency.js';
import {
  MzttViewDetail,
  type MzttDetailCandidate,
} from '../../../src/render/features/virtualGeometry/mztt/MzttViewDetail.js';

interface DetailSlot {
  readonly input: MzttDetailCandidate;
  readonly set?: NativeGeometrySet;
}
interface TrialRow {
  readonly index: number;
  readonly set: NativeGeometrySet;
  readonly bank: NativeGeometryBank;
  readonly pages: Uint8Array;
  readonly predecessorPins: Uint8Array;
  predecessorCut?: Uint8Array;
  initialResidentPages?: number;
  active: boolean;
}

const noBank = 0xffffffff;
const noIndexed: readonly IndexedDraw[] = [];
let tile: MzttViewDetail | undefined;
let models: ModelCollection | undefined;
let trial: MzttGpuOrbitTrial | undefined;
let retiredTrial: { components: number; surfaceFrames: number; retiredRows: number } | undefined;

function detailSlots(owner: MzttViewDetail): readonly DetailSlot[] {
  return (owner as unknown as { readonly _entries: readonly DetailSlot[] })._entries;
}

/** One resident cohort for the pilot. New entries keep the existing indexed path until another tile lifetime. */
class MzttGpuOrbitTrial {
  private readonly _cover = new Set<number>();
  private readonly _bySet = new Map<NativeGeometrySet, number>();
  surfaceFrames = 0;
  readinessAdds = 0;
  readinessRemovals = 0;
  feedbackEnabled = true;
  retiredRows = 0;

  private constructor(
    readonly owner: MzttViewDetail,
    readonly models: ModelCollection,
    readonly backend: WebGPUBackend,
    readonly rows: readonly TrialRow[],
    readonly clusterCapacity: number,
    readonly view: ModelViewUniforms,
    readonly selection: NativeGpuLodBatch,
    readonly raster: NativeGpuClusterRaster,
    readonly feedback: NativeGpuLodFeedback,
    readonly program: Awaited<ReturnType<typeof NativeGpuLodBatch.prepareProgram>>,
    private readonly _previousGeometry: SceneGeometryWork | undefined
  ) {}

  static async create(
    owner: MzttViewDetail,
    models: ModelCollection,
    retainPredecessor: boolean,
    groupAdmission: boolean
  ) {
    const { _backend: backend, _colorScale: scale } = models as unknown as {
      _backend: WebGPUBackend;
      _colorScale: number;
    };
    const rows: TrialRow[] = [];
    for (const { input, set } of detailSlots(owner)) {
      if (set === undefined) {
        continue;
      }
      const bank = (set as unknown as { readonly _bank: NativeGeometryBank })._bank;
      rows.push({
        index: input.index,
        set,
        bank,
        pages: new Uint8Array(bank.directory.pages.length),
        predecessorPins: new Uint8Array(bank.directory.pages.length),
        active: true,
      });
    }
    const clusterCapacity = rows.reduce((sum, { set }) => sum + set.lod.selected.length, 0);
    if (rows.length === 0 || !NativeGpuClusterRaster.supports(backend.device, rows.length, clusterCapacity)) {
      throw new Error('MZTT pilot has no admitted cluster-raster cohort.');
    }
    const pool = rows[0]!.bank.pool!;
    const view = await ModelViewUniforms.create(backend);
    let program: Awaited<ReturnType<typeof NativeGpuLodBatch.prepareProgram>> | undefined;
    let selection: NativeGpuLodBatch | undefined;
    let raster: NativeGpuClusterRaster | undefined;
    let feedback: NativeGpuLodFeedback | undefined;
    try {
      program = await NativeGpuLodBatch.prepareProgram(backend, 'cluster-list', groupAdmission);
      selection = await NativeGpuLodBatch.create(
        backend,
        rows.map(({ bank, set }) => ({
          directory: bank.directory,
          modelMatrix: set.surface.borrowClusterPlacement().world,
          options: {
            maximumPixelsPerEdge: set.lod.maximumPixelsPerEdge,
            hysteresis: set.lod.hysteresis,
          },
          installedRoot: bank.borrowPageAddress(0)!,
          geometryPreparation: set.lod.borrowPreparedData(),
        })),
        program
      );
      raster = await NativeGpuClusterRaster.create(backend, pool.banks, rows.length, clusterCapacity);
      await raster.addSelection(
        selection,
        rows.map((_, index) => index)
      );
      raster.attachView(view);
      raster.setColorScale(scale);
      for (const [index, { set }] of rows.entries()) {
        const placement = set.surface.borrowClusterPlacement();
        raster.setPlacement(index, { ...placement, projection: view.acquireProjection(placement.world) });
      }
      raster.uploadPlacements();
      feedback = NativeGpuLodFeedback.create(
        backend,
        selection,
        raster,
        rows.map((row) => (pages, triangles, submissionSerial) => {
          if (row.active && trial?.feedbackEnabled) {
            row.set.applyGpuDemand(pages, triangles, submissionSerial);
          }
        })
      );
      // The tile may retire while its real native pipelines are being prepared.
      const admitted = new Set(detailSlots(owner).map(({ set }) => set));
      if (owner !== tile || rows.some(({ set }) => !admitted.has(set))) {
        throw new Error('MZTT detail membership changed before GPU trial publication.');
      }
      const previous = (backend as unknown as { readonly _geometryWork?: SceneGeometryWork })._geometryWork;
      const result = new MzttGpuOrbitTrial(
        owner,
        models,
        backend,
        rows,
        clusterCapacity,
        view,
        selection,
        raster,
        feedback,
        program,
        previous
      );
      for (const [local, row] of rows.entries()) {
        const lod = row.set.lod;
        row.predecessorCut = lod.selected.slice();
        row.initialResidentPages = row.bank.directory.pages.reduce(
          (sum, _, page) => sum + Number(row.bank.pageInstalled(page)),
          0
        );
        if (retainPredecessor) {
          // Isolate the admitted CPU cut lease for this finite diagnostic. Production needs GPU-cut leases.
          row.bank.retainRanges(
            lod.spans,
            lod.spanCount,
            new Uint32Array(lod.spans.length),
            row.predecessorPins
          );
        }
        row.set.attachGpuSelection((page, ready) => result._publish(local, page, ready));
        result._cover.add(row.index);
        result._bySet.set(row.set, local);
      }
      backend.setGeometryWork(models);
      return result;
    } catch (error) {
      for (const row of rows) {
        row.bank.releaseRanges(row.predecessorPins);
      }
      await feedback?.destroy();
      raster?.destroy();
      selection?.destroy();
      program?.destroy();
      view.destroy();
      throw error;
    }
  }

  covers(component: number): boolean {
    return this._cover.has(component);
  }

  prepareFrame(camera: Camera, view: FrameView): void {
    if (this.feedback.failure !== undefined) {
      throw this.feedback.failure;
    }
    this.view.prepareFrame(view);
    this.selection.prepareFrame(camera, this.backend.height);
  }

  encode(encoder: GPUCommandEncoder): void {
    if (this.selection.needsEncode) {
      this.selection.encode(encoder);
      this.raster.encode(encoder);
      this.feedback.request();
    }
    this.raster.prepareView(this.view);
    if (this.feedbackEnabled) {
      this.feedback.encode(encoder);
    }
  }

  retire(set: NativeGeometrySet): void {
    const local = this._bySet.get(set);
    if (local === undefined) {
      return;
    }
    this._bySet.delete(set);
    const row = this.rows[local]!;
    this._cover.delete(row.index);
    row.active = false;
    this.retiredRows++;
    row.bank.releaseRanges(row.predecessorPins);
    // Cancel the old bank addresses before releasing the geometry that list entries referenced.
    for (let page = 0; page < row.pages.length; page++) {
      if (row.pages[page]) {
        this._publish(local, page, false);
      }
    }
  }

  async destroy(): Promise<void> {
    for (const row of this.rows) {
      row.active = false;
      row.bank.releaseRanges(row.predecessorPins);
    }
    if (this._previousGeometry === undefined) {
      this.backend.clearGeometryWork(this.models);
    } else {
      this.backend.setGeometryWork(this._previousGeometry);
    }
    try {
      await this.feedback.destroy();
    } finally {
      this.raster.destroy();
      this.selection.destroy();
      this.program.destroy();
      this.view.destroy();
    }
  }

  async audit() {
    const { bins, indirect, references, binCount } = this.raster.borrowRasterAudit();
    const binWords = 1 + binCount * 3;
    const indirectWords = binCount * 4;
    const refWords = this.clusterCapacity * 2;
    const refStart = binWords + indirectWords;
    let nextWord = refStart + refWords;
    const cutCopies = this.rows.map((_, local) => {
      const source = this.selection.borrowComponent(local);
      const length = 1 + source.data.clusters * 3;
      const copy = { source, length, destination: nextWord };
      nextWord += length;
      return copy;
    });
    const device = this.backend.device;
    const buffer = device.createBuffer({
      size: nextWord * 4,
      usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST,
    });
    try {
      const encoder = device.createCommandEncoder({ label: 'MZTT trial cold cut audit' });
      encoder.copyBufferToBuffer(bins, 0, buffer, 0, binWords * 4);
      encoder.copyBufferToBuffer(indirect, 0, buffer, binWords * 4, indirectWords * 4);
      encoder.copyBufferToBuffer(references, 0, buffer, refStart * 4, refWords * 4);
      for (const { source, length, destination } of cutCopies) {
        encoder.copyBufferToBuffer(
          source.indirectBuffer,
          source.argumentWord * 4,
          buffer,
          destination * 4,
          length * 4
        );
      }
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(buffer.getMappedRange());
      let clusters = 0;
      let triangles = 0;
      let changedClusters = 0;
      const components = new Set<number>();
      const referencesByComponent = new Uint32Array(this.rows.length);
      const addresses = new Map<string, number>();
      for (let bin = 0; bin < binCount; bin++) {
        const start = words[2 + bin * 3]!;
        const count = words[binWords + bin * 4 + 1]!;
        for (let i = 0; i < count; i++) {
          const packed = words[refStart + (start + i) * 2 + 1]!;
          const component = (packed & 0x7fffffff) >>> 8;
          const address = component + '/' + words[refStart + (start + i) * 2]! + '/' + (packed & 255);
          addresses.set(address, (addresses.get(address) ?? 0) + 1);
          components.add(component);
          referencesByComponent[component] = referencesByComponent[component]! + 1;
          triangles += packed & 255;
          changedClusters += packed >>> 31;
        }
        clusters += count;
      }
      if (clusters !== words[0] || clusters === 0 || triangles === 0) {
        throw new Error('MZTT trial did not render an admitted GPU cluster list.');
      }
      const selected = cutCopies.map(({ source, destination }, local) => {
        const row = this.rows[local]!;
        const count = words[destination]!;
        if (count > source.data.clusters) {
          throw new Error('GPU cut contains invalid cluster count.');
        }
        const predecessor = row.predecessorCut!;
        let overlap = 0;
        let absentReferences = 0;
        for (let i = 0; i < count; i++) {
          const base = destination + 1 + i * 3;
          overlap += predecessor[words[base]!] === 1 ? 1 : 0;
          const address = local + '/' + words[base + 1]! + '/' + words[base + 2]! / 3;
          const references = addresses.get(address) ?? 0;
          if (references === 0) {
            absentReferences++;
          } else {
            addresses.set(address, references - 1);
          }
        }
        return {
          component: row.index,
          priorClusters: predecessor.reduce((sum, value) => sum + Number(value !== 0), 0),
          gpuClusters: count,
          overlap,
          absentReferences,
          residentBefore: row.initialResidentPages,
          residentNow: row.pages.reduce((sum, value) => sum + value, 0),
          protectedPages: row.predecessorPins.reduce((sum, value) => sum + value, 0),
        };
      });
      return {
        clusters,
        triangles,
        changedClusters,
        visibleComponents: [...components].map((local) => this.rows[local]!.index),
        componentCuts: this.rows.map((row, local) => [row.index, referencesByComponent[local]!]),
        selected,
        unmatchedReferences: [...addresses.values()].reduce((sum, count) => sum + count, 0),
        surfaceFrames: this.surfaceFrames,
        feedbackSnapshots: this.feedback.snapshots,
        readinessAdds: this.readinessAdds,
        readinessRemovals: this.readinessRemovals,
        viewUploads: this.selection.viewUploads,
        rasterBuilds: this.raster.encodes,
        retiredRows: this.retiredRows,
      };
    } finally {
      buffer.destroy();
    }
  }

  private _publish(local: number, page: number, ready: boolean): void {
    const row = this.rows[local]!;
    if (row.pages[page] !== Number(ready)) {
      this.readinessAdds += Number(ready);
      this.readinessRemovals += Number(!ready);
    }
    row.pages[page] = Number(ready);
    if (ready) {
      const address = row.bank.borrowPageAddress(page)!;
      this.selection.setPageAddress(local, page, address.indexBase);
      this.raster.setPageBank(local, page, address.bank);
    } else {
      this.raster.setPageBank(local, page, noBank);
    }
    this.selection.setPageReady(local, page, ready);
  }
}

const prepareTile = TileGpuResidency.prototype.prepareFrame;
TileGpuResidency.prototype.prepareFrame = function (...args: Parameters<typeof prepareTile>) {
  const draws = prepareTile.apply(this, args);
  tile = this.resident?.detail;
  return draws;
};
const draw = MzttViewDetail.prototype.drawComponent;
MzttViewDetail.prototype.drawComponent = function (index, camera, view) {
  if (trial?.owner === this && trial.covers(index)) {
    return noIndexed;
  }
  return draw.call(this, index, camera, view);
};
const prepareModels = ModelCollection.prototype.prepareFrame;
ModelCollection.prototype.prepareFrame = function (camera, view = camera.frameView) {
  models = this;
  const draws = prepareModels.call(this, camera, view);
  trial?.prepareFrame(camera, view);
  return draws;
};
const encode = ModelCollection.prototype.encode;
ModelCollection.prototype.encode = function (encoder) {
  encode.call(this, encoder);
  trial?.encode(encoder);
};
const surface = ModelCollection.prototype.encodeSurface;
ModelCollection.prototype.encodeSurface = function (pass, format, temporal) {
  surface.call(this, pass, format, temporal);
  if (trial !== undefined) {
    trial.raster.encodeSurface(pass, format, temporal);
    trial.surfaceFrames++;
  }
};
const settle = ModelCollection.prototype.settle;
ModelCollection.prototype.settle = function (submitted) {
  settle.call(this, submitted);
  trial?.raster.settle(submitted);
  trial?.feedback.settle(submitted);
};
const destroySet = NativeGeometrySet.prototype.destroy;
NativeGeometrySet.prototype.destroy = function (...args: Parameters<typeof destroySet>) {
  trial?.retire(this);
  return destroySet.apply(this, args);
};
const destroyDetail = MzttViewDetail.prototype.destroy;
MzttViewDetail.prototype.destroy = async function () {
  if (trial?.owner === this) {
    const resident = trial;
    trial = undefined;
    retiredTrial = {
      components: resident.rows.length,
      surfaceFrames: resident.surfaceFrames,
      retiredRows: resident.retiredRows,
    };
    try {
      await resident.destroy();
    } finally {
      await destroyDetail.call(this);
    }
    return;
  }
  await destroyDetail.call(this);
};

/** Adopt the prepared 03 cohort once at a fixed camera boundary. */
export async function activateGpuOrbitTrial(
  enabled: boolean,
  retainPredecessor = false,
  groupAdmission = false
) {
  if (tile === undefined || models === undefined) {
    throw new Error('No visible MZTT model at the trial boundary.');
  }
  const cpu = detailSlots(tile).flatMap(({ input, set }) =>
    set === undefined
      ? []
      : [
          {
            component: input.index,
            clusters: set.lod.clusterCount,
            fineClusters: set.lod.selectedDetailClusters,
            triangles: set.lod.triangleCount,
          },
        ]
  );
  if (cpu.length === 0 || cpu.every(({ fineClusters }) => fineClusters === 0)) {
    throw new Error('No CPU-refined MZTT component at the trial boundary.');
  }
  if (enabled) {
    trial = await MzttGpuOrbitTrial.create(tile, models, retainPredecessor, groupAdmission);
  }
  return { cpu, gpu: trial?.rows.length ?? 0 };
}

/** A cold diagnostic copy; never called during the FPS windows. */
export async function auditGpuOrbitTrial() {
  return { active: await trial?.audit(), retired: retiredTrial, resident: tile !== undefined };
}

/** Diagnostic pause at a fixed pose after the outgoing cut's pages are pinned. */
export function pauseGpuOrbitFeedback(clearDemand: boolean): void {
  const active = trial!;
  active.feedbackEnabled = false;
  if (clearDemand) {
    for (const row of active.rows) {
      row.set.applyGpuDemand(new Uint32Array(row.pages.length), row.set.inspect().triangles!);
    }
  }
}
