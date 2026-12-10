import { MeshoptDecoder } from '../../../codecs/meshopt/meshopt_decoder.mjs';
import { readNativeGeometryPages } from '../readNativeGeometryPages.js';
import type { MzttGeometry, PreparedMzttTile } from '../../../../shared/nanite/MzttTile.js';
import { admitTileBootstrap, Codec, Layout, sectionCount, sectionWord, Slot } from './tileBootstrap.js';
import type { TileBootstrap } from './tileBootstrap.js';

export const MZTT_CACHE_ABI = 'mztt-1.0-profile1-prepared1';

export type PreparedTile = PreparedMzttTile;

function readRoot(tile: TileBootstrap, row: number): ArrayBuffer {
  const { words, bytes } = tile;
  const offset = sectionWord(words, Slot.rootBytes) * 4 + words[row + 1]!;
  const stored = bytes.subarray(offset, offset + words[row + 2]!);
  const format = words[row + 10]!;
  if ((format & 0xffff) === Codec.raw) {
    return stored.slice().buffer;
  }

  const layout = format >>> 16;
  const stride = layout === Layout.glassPosition ? 12 : 4;
  const output = new Uint8Array(words[row + 3]!);
  if (layout === Layout.glassIndex) {
    MeshoptDecoder.decodeIndexSequence(output, output.length / stride, stride, stored);
  } else {
    MeshoptDecoder.decodeVertexBuffer(output, output.length / stride, stride, stored);
  }
  return output.buffer;
}

/** Validate and decode the coarse cut once. The copied numeric index ends before the inline root payload. */
export async function prepareTile(buffer: ArrayBuffer, signal: AbortSignal): Promise<PreparedTile> {
  const tile = admitTileBootstrap(buffer);
  if (tile.usesMeshopt) {
    await MeshoptDecoder.ready;
  }
  const { words } = tile;
  const metadata = buffer.slice(0, sectionWord(words, Slot.rootBytes) * 4);
  const geometries: MzttGeometry[] = [];
  let byteLength = metadata.byteLength;
  const count = sectionCount(words, Slot.geometry);
  const pageBase = sectionWord(words, Slot.page);
  let row = sectionWord(words, Slot.geometry);
  for (let index = 0; index < count; index++, row += 24) {
    signal.throwIfAborted();
    const first = pageBase + words[row + 20]! * 20;
    const vertices = readRoot(tile, first);
    if (words[row + 21] === 1) {
      const data = readNativeGeometryPages([{ pageIndex: 0, bytes: vertices, dependencies: [] }], 'root');
      if (data.triangleCount * 3 !== words[first + 9]) {
        throw new Error('MZTT installed root differs from the exported coarse coverage.');
      }
      byteLength += data.source.byteLength + data.parameters.buffer.byteLength;
      geometries.push({ kind: 'native', data });
    } else {
      const indices = readRoot(tile, first + 20);
      byteLength += vertices.byteLength + indices.byteLength;
      geometries.push({ kind: 'glass', positions: vertices, indices });
    }
  }
  return { metadata, geometries, byteLength };
}
