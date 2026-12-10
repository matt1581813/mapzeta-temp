import { loadMeshoptGpuBlock } from './loadMeshoptGpuBlock.js';
import type {
  MeshoptGpuGeometryRequest,
  MeshoptGpuGeometryData,
} from '../../shared/data/MeshoptGpuGeometry.js';

/** Download CPU metadata and encoded GPU streams under one existing Resource job; no positions or indices are decoded on CPU. */
export async function loadMeshoptGpuGeometry(
  request: MeshoptGpuGeometryRequest,
  signal: AbortSignal
): Promise<MeshoptGpuGeometryData> {
  const positions = await loadMeshoptGpuBlock(request.positions, request.original.positions, signal);
  const indices = await loadMeshoptGpuBlock(request.indices, request.original.indices, signal);
  if (
    positions.metadata.role !== 1 ||
    indices.metadata.role !== 2 ||
    positions.metadata.parameters.length !== 0 ||
    indices.metadata.parameters.length !== 0 ||
    positions.metadata.vertexCount !== request.original.positions.byteLength / 12 ||
    indices.metadata.vertexCount !== positions.metadata.vertexCount ||
    indices.metadata.triangleCount !== request.original.indices.byteLength / 12
  ) {
    throw new Error('GPU geometry metadata does not match its original layout.');
  }
  return {
    positions: positions.source,
    indices: indices.source,
    positionEncoding: positions.metadata.encoding,
    indexEncoding: indices.metadata.encoding,
    minimum: positions.metadata.minimum,
    maximum: positions.metadata.maximum,
  };
}
