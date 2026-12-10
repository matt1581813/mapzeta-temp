import { readNativeEncodedBytes } from '../../codecs/meshopt/loadMeshoptBlock.js';
import {
  preparedRootBatchMagic,
  preparedRootBatchVersion,
} from '../../../shared/nanite/NativePreparedRoots.js';
import type {
  NativePreparedBlock,
  NativePreparedRootBatch,
} from '../../../shared/nanite/NativePreparedRoots.js';
import type { NativeStreamPageResult } from '../../../shared/nanite/NativeStream.js';

export interface PreparedRootRow {
  readonly directory: ArrayBuffer;
  readonly root: Omit<NativeStreamPageResult, 'key'>;
  readonly topology?: Uint32Array<ArrayBuffer>;
}

/** Read and verify one bounded startup object before creating directory or native payload views. */
export async function loadNativePreparedBlock(
  block: NativePreparedBlock,
  signal: AbortSignal
): Promise<ArrayBuffer> {
  const bytes = await readNativeEncodedBytes({ url: block.url, storedByteLength: block.byteLength }, signal);
  signal.throwIfAborted();
  return bytes.buffer;
}

/** MZRB contains ordered directory bytes, raw root bytes and installation parameters. */
export async function loadPreparedRootBatch(
  batch: NativePreparedRootBatch,
  signal: AbortSignal
): Promise<readonly PreparedRootRow[]> {
  const buffer = await loadNativePreparedBlock(batch.block, signal);
  if (buffer.byteLength < 16 || buffer.byteLength % 4 !== 0) {
    throw new RangeError('Invalid prepared root batch size.');
  }
  const words = new Uint32Array(buffer);
  const version = words[1];
  if (
    words[0] !== preparedRootBatchMagic ||
    (version !== 1 && version !== preparedRootBatchVersion) ||
    words[2] !== batch.count ||
    words[3] !== buffer.byteLength
  ) {
    throw new TypeError('Invalid prepared root batch header.');
  }
  let offset = 4;
  const headerWords = version === 1 ? 10 : 11;
  const rows: PreparedRootRow[] = [];
  for (let i = 0; i < batch.count; i++) {
    if (offset + headerWords > words.length || words[offset] !== batch.first + i) {
      throw new RangeError('Prepared root batch row differs from the requested resource.');
    }
    const directoryLength = words[offset + 1]!;
    const sourceLength = words[offset + 2]!;
    const parameterWords = words[offset + 3]!;
    const vertexBase = words[offset + 4]!;
    const indexBase = words[offset + 5]!;
    const vertexCount = words[offset + 6]!;
    const triangleCount = words[offset + 7]!;
    const clusterCount = words[offset + 8]!;
    const referenceCount = words[offset + 9]!;
    const topologyWords = version === 1 ? 0 : words[offset + 10]!;
    const directoryStart = (offset + headerWords) * 4;
    const sourceStart = directoryStart + directoryLength;
    const parameterStart = sourceStart + sourceLength;
    const topologyStart = parameterStart + parameterWords * 4;
    const end = topologyStart + topologyWords * 4;
    if (
      directoryLength === 0 ||
      directoryLength % 4 !== 0 ||
      directoryLength > 1048576 ||
      sourceLength === 0 ||
      sourceLength % 4 !== 0 ||
      sourceLength > 1048576 ||
      end > buffer.byteLength ||
      parameterWords !== clusterCount * 64 + vertexCount ||
      (version !== 1 && topologyWords < 16)
    ) {
      throw new RangeError('Prepared root batch contains an invalid byte range.');
    }
    rows.push({
      directory: buffer.slice(directoryStart, sourceStart),
      ...(topologyWords === 0 ? {} : { topology: new Uint32Array(buffer.slice(topologyStart, end)) }),
      root: {
        kind: 'page',
        pageIndex: 0,
        vertexBase,
        indexBase,
        data: {
          source: buffer.slice(sourceStart, parameterStart),
          parameters: new Uint32Array(buffer.slice(parameterStart, topologyStart)),
          vertexCount,
          triangleCount,
          clusterCount,
          referenceCount,
          pageCount: 1,
        },
      },
    });
    offset = end / 4;
  }
  if (offset !== words.length) {
    throw new RangeError('Prepared root batch contains unused bytes.');
  }
  return rows;
}
