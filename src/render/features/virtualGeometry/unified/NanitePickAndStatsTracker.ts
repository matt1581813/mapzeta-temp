import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import type { NaniteDrawSample } from '../../../../shared/protocol/SceneProtocol.js';
import type { PickDraws } from '../../picking/PickPass.js';
import type { ResolveNanitePick } from './NaniteModelMounter.js';
import type { NaniteRasterPass } from './NaniteRasterPass.js';
import type { NaniteVisibilityPass } from './NaniteVisibilityPass.js';

/**
 * Owns cluster-slot-to-page reverse pick lookup tables and asynchronous GPU draw-statistics
 * readback for NaniteUnifiedRuntime.
 */
export class NanitePickAndStatsTracker {
  readonly instanceMeta = new Map<
    number,
    { readonly component: number; readonly resolve: ResolveNanitePick }
  >();
  drawSample: NaniteDrawSample | undefined;

  private _slotPageIndex = new Int32Array(32_768).fill(-1);
  private _slotLocalCluster = new Uint16Array(32_768);
  private _drawStatsBacking: ManagedBufferBacking | undefined;
  private _drawStatsRequested = false;
  private _drawStatsEncoded = false;
  private _drawStatsMapping: Promise<void> | undefined;
  private _drawStatsDeferredRelease = false;

  constructor(private readonly _backend: WebGPUBackend) {}

  recordPickSlots(pageIndex: number, clusterSlots: Uint32Array): void {
    let maxSlot = -1;
    for (let i = 0; i < clusterSlots.length; i++) {
      if (clusterSlots[i]! > maxSlot) {
        maxSlot = clusterSlots[i]!;
      }
    }
    if (maxSlot >= this._slotPageIndex.length) {
      let nextLen = this._slotPageIndex.length;
      while (nextLen <= maxSlot) {
        nextLen *= 2;
      }
      const nextPages = new Int32Array(nextLen).fill(-1);
      nextPages.set(this._slotPageIndex);
      const nextLocals = new Uint16Array(nextLen);
      nextLocals.set(this._slotLocalCluster);
      this._slotPageIndex = nextPages;
      this._slotLocalCluster = nextLocals;
    }
    for (let i = 0; i < clusterSlots.length; i++) {
      const slot = clusterSlots[i]!;
      this._slotPageIndex[slot] = pageIndex;
      this._slotLocalCluster[slot] = i;
    }
  }

  clearPickSlots(clusterSlots: Uint32Array): void {
    for (let i = 0; i < clusterSlots.length; i++) {
      const slot = clusterSlots[i]!;
      if (slot < this._slotPageIndex.length) {
        this._slotPageIndex[slot] = -1;
      }
    }
  }

  encodePick(
    vis: NaniteVisibilityPass,
    raster: NaniteRasterPass,
    hasGlass: boolean,
    pick: PickDraws
  ): void {
    const pageSnap = this._slotPageIndex.slice();
    const localSnap = this._slotLocalCluster.slice();
    const instSnap = new Map(this.instanceMeta);
    const resolveHit = (instanceId: number, clusterSlot: number, packedTriVert: number) => {
      const meta = instSnap.get(instanceId);
      const page = pageSnap[clusterSlot] ?? -1;
      if (meta === undefined || page < 0) {
        throw new Error('Pick hit does not belong to live unified Nanite geometry.');
      }
      return meta.resolve({
        component: meta.component,
        page,
        cluster: localSnap[clusterSlot]!,
        triangle: packedTriVert & 0xffff,
        vertex: packedTriVert >>> 16,
      });
    };
    if (vis.encodePick(pick, resolveHit)) {
      if (hasGlass) {
        raster.encodePick(pick, resolveHit, 2);
      }
      return;
    }
    raster.encodePick(pick, resolveHit);
  }

  requestDrawStatistics(isClosed: boolean): void {
    if (isClosed || this._drawStatsMapping !== undefined) {
      return;
    }
    if (this._drawStatsBacking === undefined) {
      const res = this._backend.buffers!.tryCreateBacking({
        label: 'nanite unified draw stats readback',
        size: 64,
        usage: 1 /* MAP_READ */ | 8 /* COPY_DST */,
      });
      if ('reason' in res) {
        throw new RangeError(`Unified draw stats backing rejected: ${res.reason}`, { cause: res });
      }
      this._drawStatsBacking = res;
    }
    this._drawStatsRequested = true;
  }

  encodeDrawStatistics(encoder: GPUCommandEncoder, hzbStateBuffer: GPUBuffer): void {
    if (
      !this._drawStatsRequested ||
      this._drawStatsBacking === undefined ||
      this._drawStatsMapping !== undefined
    ) {
      return;
    }
    encoder.copyBufferToBuffer(hzbStateBuffer, 0, this._drawStatsBacking.resource.resource!, 0, 64);
    this._drawStatsEncoded = true;
    this._drawStatsRequested = false;
  }

  settleDrawStatistics(submitted: boolean, frameSerial: number, isClosed: () => boolean): void {
    if (submitted) {
      if (this._drawStatsEncoded && this._drawStatsBacking !== undefined) {
        this._drawStatsEncoded = false;
        const backing = this._drawStatsBacking;
        const buffer = backing.resource.resource!;
        this._drawStatsMapping = buffer
          .mapAsync(1)
          .then(
            () => {
              try {
                if (!isClosed()) {
                  const w = new Uint32Array(buffer.getMappedRange(0, 64));
                  this.drawSample = {
                    frameSerial,
                    opaqueCandidateClusters: w[0]! + w[1]!,
                    opaqueCandidateTriangles: w[8]!,
                    opaqueDrawnClusters: w[0]! + w[3]!,
                    opaqueDrawnTriangles: w[9]! + w[10]!,
                    glassCandidateClusters: w[2]!,
                    glassCandidateTriangles: w[11]!,
                    glassDrawnClusters: w[4]!,
                    glassDrawnTriangles: w[12]!,
                  };
                }
              } finally {
                buffer.unmap();
              }
            },
            () => {}
          )
          .finally(() => {
            this._drawStatsMapping = undefined;
            if (this._drawStatsDeferredRelease) {
              this._drawStatsDeferredRelease = false;
              this._backend.buffers!.releaseBacking(backing);
            }
          });
      }
    } else if (this._drawStatsEncoded) {
      this._drawStatsEncoded = false;
      this._drawStatsRequested = true;
    }
  }

  async destroy(): Promise<void> {
    await this._drawStatsMapping;
    if (this._drawStatsBacking !== undefined) {
      if (this._drawStatsMapping === undefined) {
        this._backend.buffers!.releaseBacking(this._drawStatsBacking);
      } else {
        this._drawStatsDeferredRelease = true;
      }
      this._drawStatsBacking = undefined;
    }
  }
}
