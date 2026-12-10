import { loadMeshoptBlock } from '../codecs/meshopt/loadMeshoptBlock.js';
import type { MeshoptGeometryRequest, MeshoptGeometryData } from '../../shared/data/MeshoptGeometry.js';

const positionEncoding = { mode: 'vertex', stride: 12 } as const;
const indexEncoding = { mode: 'indexSequence', stride: 4 } as const;
/** Decode real static meshopt streams in Resource under the original job/cancellation owner.
 * @param request Already-admitted content identities;positions retain source units and axes.
 * @param signal Existing Resource job signal;neither main nor Scene decodes geometry.
 * @returns Independently owned positions/indices and actual numeric bounds for direct transfer.
 * @throws HTTP/codec/integrity/cancellation or malformed finite geometry errors.
 */
export async function loadMeshoptGeometry(
  request: MeshoptGeometryRequest,
  signal: AbortSignal
): Promise<MeshoptGeometryData> {
  const positions = new Float32Array(await loadMeshoptBlock(request.positions, signal, positionEncoding));
  const indices = new Uint32Array(await loadMeshoptBlock(request.indices, signal, indexEncoding));
  const minimum: [number, number, number] = [Infinity, Infinity, Infinity];
  const maximum: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let index = 0; index < positions.length; index++) {
    const value = positions[index]!;
    if (!Number.isFinite(value)) {
      throw new RangeError('Meshopt positions must be finite.');
    }
    const axis = index % 3;
    minimum[axis] = Math.min(minimum[axis]!, value);
    maximum[axis] = Math.max(maximum[axis]!, value);
  }
  const vertices = positions.length / 3;
  for (const index of indices) {
    if (index >= vertices) {
      throw new RangeError('Meshopt index is outside the decoded vertex stream.');
    }
  }
  signal.throwIfAborted();
  return { positions, indices, minimum, maximum };
}
