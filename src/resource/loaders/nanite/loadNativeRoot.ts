import { loadMeshoptBlock } from '../../codecs/meshopt/loadMeshoptBlock.js';
import type { NativeRootData, NativeRootRequest } from '../../../shared/nanite/NativeRoot.js';
import { readNativeRootPage } from './readNativeRootPage.js';
import type { NativeDetailRequest } from '../../../shared/nanite/NativeGeometry.js';

const nativeEncoding = { mode: 'vertex', stride: 4 } as const;

/** Fetch and decode one fixed-size root under the existing Resource job/cancellation budget.
 * @param request Admitted absolute URL and exact v3 block identity.
 * @param signal This job's native cancellation owner.
 * @returns Meshopt-decoded UE bytes and admitted GPU installation metadata; never CPU fallback geometry.
 * @throws Error for HTTP/length/hash/CRC/codec/profile errors, or AbortError on cancellation.
 */
export async function loadNativeRoot(
  request: NativeRootRequest,
  signal: AbortSignal
): Promise<NativeRootData> {
  return readNativeRootPage(await loadNativeBlock(request, signal));
}
/** Decode one integrity-identified block, preserving unpadded native bytes for independently packed detail ranges.
 * Modification: Codex,2026-11-12; share bounded decoding with native page closures, retaining legacy root error semantics.
 * @param request Already-admitted root or detail transport record.
 * @param signal Existing native job cancellation owner.
 * @param range Optional admitted detail range; omission requests the root's complete encoded body.
 * @returns Exact unpadded decoded native bulk.
 * @throws HTTP/Range/length/hash/codec or cancellation errors.
 */
export function loadNativeBlock(
  request: NativeRootRequest,
  signal: AbortSignal,
  range?: NativeDetailRequest
): Promise<ArrayBuffer> {
  return loadMeshoptBlock(request, signal, nativeEncoding, range);
}
