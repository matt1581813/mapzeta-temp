import type { NativeGeometryRequest, NativeGeometryData } from '../../../shared/nanite/NativeGeometry.js';
import { loadNativeBlock } from './loadNativeRoot.js';
import { readNativeGeometryPages } from './readNativeGeometryPages.js';
import type { NativePageInput } from './readNativeGeometryPages.js';

/** Load a finite native dependency closure inside one existing Resource admission credit.
 * @param request Admitted same-origin root/details, bounded before any fetch.
 * @param signal Existing cancellable native job; partial CPU storage is not published on failure.
 * @returns One transferred installation package after every required page passes integrity/profile checks.
 * @throws Actual transport/Range/codec/dependency or cancellation error; never a partial successful closure.
 */
export async function loadNativeGeometry(
  request: NativeGeometryRequest,
  signal: AbortSignal
): Promise<NativeGeometryData> {
  const pages: NativePageInput[] = [
    { pageIndex: 0, bytes: await loadNativeBlock(request.root, signal), dependencies: [] },
  ];
  // Sequential, same-origin requests cannot exceed this one admitted server/native credit.
  for (const detail of request.details) {
    pages.push({
      pageIndex: detail.pageIndex,
      bytes: await loadNativeBlock(detail, signal, detail),
      dependencies: detail.dependencyPageIndices,
    });
  }
  signal.throwIfAborted();
  return readNativeGeometryPages(pages, request.cut);
}
