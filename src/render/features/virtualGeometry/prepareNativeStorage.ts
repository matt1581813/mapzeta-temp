import type { NativeLodDirectory } from '../../../shared/nanite/NativeLodDirectory.js';
import type { NativeStorageRequirements } from '../../../shared/nanite/NativePreparedRoots.js';
import type { NativeGeometryStorageOptions } from './NativeGeometryPool.js';
import { NATIVE_RESIDENCY_MAXIMUM_SLOTS } from '../../../shared/nanite/NativeProfileLimits.js';

/** Root and detail rasters coexist with Meshopt staging in the same Scene manager. Keep the byte cap. */
export const nativeModelBufferManagerOptions = { budgetBytes: 1536 * 1024 * 1024, maximumBackings: 512 };

/** Renderer-internal physical plan. Feature callers use createManaged and do not choose these dimensions. */
export interface NativeStoragePlan {
  readonly vertices: number;
  readonly indices: number;
  readonly maximumPages: number;
  readonly banks: number;
  readonly capacityBytes: number;
}
/** Prepare paired stream slicing at storage creation;also usable by cold admission diagnostics without allocating native memory.
 * @param directories Admitted resource layouts,not raw external JSON.
 * @param options Logical resident/metadata budget.
 * @param limits Owning device's actual granted capabilities;never adapter maxima.
 * @param placementCounts Maximum compacted copies per geometry page; omitted for singleton catalogs.
 * @returns Internal bounded physical plan used by the existing Manager/Nanite allocator.
 * @throws RangeError for an invalid logical budget or an indivisible page that cannot fit.
 */
export function prepareNativeStorage(
  directories: readonly NativeLodDirectory[],
  options: NativeGeometryStorageOptions,
  limits: Pick<GPUSupportedLimits, 'maxBufferSize' | 'maxStorageBufferBindingSize'>,
  placementCounts?: readonly number[]
): NativeStoragePlan {
  let pageVertices = 0;
  let pageIndices = 0;
  let rootVertices = 0;
  let rootIndices = 0;
  let pages = 0;
  for (const [index, directory] of directories.entries()) {
    const placements = placementCounts?.[index] ?? 1;
    pages += directory.pages.length;
    const root = directory.pages[0]!;
    rootVertices += root.vertexCount;
    rootIndices += root.triangleCount * 3 * placements;
    for (const page of directory.pages) {
      pageVertices = Math.max(pageVertices, page.vertexCount);
      pageIndices = Math.max(pageIndices, page.triangleCount * 3 * placements);
    }
  }
  return prepareNativeStorageFromRequirements(
    { pageVertices, pageIndices, rootVertices, rootIndices, pages },
    options,
    limits
  );
}

/** Plan the same bounded BANK allocation before the prepared directories arrive. */
export function prepareNativeStorageFromRequirements(
  requirements: NativeStorageRequirements,
  options: NativeGeometryStorageOptions,
  limits: Pick<GPUSupportedLimits, 'maxBufferSize' | 'maxStorageBufferBindingSize'>
): NativeStoragePlan {
  const budget = options.budgetBytes;
  const { pageVertices, pageIndices, rootVertices, rootIndices, pages } = requirements;
  if (!Number.isSafeInteger(budget) || budget < 1 || pages === 0) {
    throw new RangeError('Native geometry storage needs a positive resident budget and admitted resources.');
  }
  // Catalog pages describe every LOD, whereas slots track only simultaneous residency.
  // Keep explicit caller quotas subject to the ledger's admission; cap only the derived default.
  const maximumPages = options.maximumResidentPages ?? Math.min(pages, NATIVE_RESIDENCY_MAXIMUM_SLOTS);
  const streamBytes = Math.min(limits.maxBufferSize, limits.maxStorageBufferBindingSize);
  const deviceVertices = Math.floor(streamBytes / 12);
  const deviceIndices = Math.floor(streamBytes / 4);
  const minimumBankBytes = pageVertices * 24 + pageIndices * 4;
  const maximumBankBytes = Math.min(32 * 1024 * 1024, deviceVertices * 24 + deviceIndices * 4);
  if (
    pageVertices > deviceVertices ||
    pageIndices > deviceIndices ||
    minimumBankBytes > Math.min(budget, maximumBankBytes)
  ) {
    throw new RangeError(
      'Native storage cannot hold one admitted page within the resident budget/device capability.'
    );
  }
  const originalQuanta = Math.floor(
    Math.min(
      deviceVertices / pageVertices,
      deviceIndices / pageIndices,
      Math.min(budget, 32 * 1024 * 1024) / minimumBankBytes
    )
  );
  const originalBankBytes = originalQuanta * minimumBankBytes;
  // Single-BANK clients retain their established allocation granularity and capacity.
  if (budget < originalBankBytes * 2) {
    return {
      vertices: pageVertices * originalQuanta,
      indices: pageIndices * originalQuanta,
      maximumPages,
      banks: 1,
      capacityBytes: originalBankBytes,
    };
  }
  const banks = Math.min(64, Math.ceil(budget / maximumBankBytes), Math.floor(budget / minimumBankBytes));
  const bytesPerBank = Math.min(maximumBankBytes, Math.floor(budget / banks));
  // Roots are always resident. Largest pages bound both streams, but do not determine their proportion.
  const desiredVertices = Math.floor(bytesPerBank / (24 + (4 * rootIndices) / rootVertices));
  const vertexFloor = Math.max(pageVertices, Math.floor((bytesPerBank - deviceIndices * 4) / 24));
  const vertexCeiling = Math.min(deviceVertices, Math.floor((bytesPerBank - pageIndices * 4) / 24));
  const vertices = Math.min(vertexCeiling, Math.max(vertexFloor, desiredVertices));
  const indices = Math.min(deviceIndices, Math.floor((bytesPerBank - 24 * vertices) / 4));
  return {
    vertices,
    indices,
    maximumPages,
    banks,
    capacityBytes: banks * (vertices * 24 + indices * 4),
  };
}
