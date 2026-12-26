import { MzftReader } from './MzftReader.js';
import { MznFeatureExtractor } from '../../features/fracture/MznFeatureExtractor.js';
import type { MznAssetStore } from './mzn/MznAssetStore.js';
import { fractureTriangleMesh } from '../../features/fracture/PrimitiveFracturer.js';
import { runWorkerCpu } from '../../scheduler/workerCpuBudget.js';
import type { NativeStreamReply, NativeStreamRequest } from '../../../shared/nanite/NativeStream.js';

export interface NativePageStoreOptions {
  /** Shared Resource Worker `MZN v1` asset store used by `fractureMznFeature`. */
  readonly mznStore?: MznAssetStore;
}

/**
 * Resource-Worker handler for `MZFT v3` BIM feature sidecar queries (picking, target resolution,
 * on-demand feature page/bounds decoding) and mesh fracture requests (`fractureMznFeature`,
 * `fractureRawMesh`). All geometry streaming now flows exclusively through `MznAssetStore`.
 */
export class NativePageStore {
  private readonly _features = new MzftReader();
  private readonly _mznFractureExtractor = new MznFeatureExtractor();
  private readonly _mznStore: MznAssetStore | undefined;

  constructor(options: NativePageStoreOptions = {}) {
    this._mznStore = options.mznStore;
  }

  get diagnostics() {
    return { entries: 0, pages: 0, pending: 0, reservedBytes: 0 };
  }

  async execute(request: NativeStreamRequest, signal: AbortSignal): Promise<NativeStreamReply> {
    signal.throwIfAborted();
    if (request.action === 'pickFeature') {
      return { kind: 'feature', identity: await this._features.read(request, signal) };
    }
    if (request.action === 'resolveFeatureTargets') {
      return { kind: 'featureTargets', results: await this._features.resolveTargets(request, signal) };
    }
    if (request.action === 'readFeaturePages') {
      return { kind: 'featurePages', pages: await this._features.readPages(request, signal) };
    }
    if (request.action === 'readFeatureBounds') {
      return { kind: 'featureBounds', bounds: await this._features.readBounds(request, signal) };
    }
    if (request.action === 'fractureMznFeature') {
      if (this._mznStore === undefined) {
        throw new Error('MZN asset store is not attached to NativePageStore.');
      }
      const extracted = await this._mznFractureExtractor.extract(
        request,
        this._mznStore,
        this._features,
        signal
      );
      const pkg = await runWorkerCpu(() => {
        signal.throwIfAborted();
        return fractureTriangleMesh({
          positions: extracted.positions,
          indices: extracted.indices,
          translucent: request.translucent,
          rayOriginLocal: request.rayOriginLocal,
          rayDirLocal: request.rayDirLocal,
          impactLocal: request.impactLocal,
          impactNormalLocal: request.impactNormalLocal,
          options: request.options,
          extractMs: extracted.extractMs,
        });
      }, 1);
      return { kind: 'fracturePackage', package: pkg };
    }
    const pkg = await runWorkerCpu(() => {
      signal.throwIfAborted();
      return fractureTriangleMesh({
        positions: request.positions,
        indices: request.indices,
        translucent: request.translucent,
        rayOriginLocal: request.rayOriginLocal,
        rayDirLocal: request.rayDirLocal,
        impactLocal: request.impactLocal,
        impactNormalLocal: request.impactNormalLocal,
        options: request.options,
        extractMs: 0,
      });
    }, 1);
    return { kind: 'fracturePackage', package: pkg };
  }

  destroy(): void {
    this._features.clear();
  }
}
