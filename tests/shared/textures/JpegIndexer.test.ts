import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  JPEG_HUFFMAN_TABLE_STRIDE,
  buildJpegHuffmanFastLut,
  collectIndexedJpegTransferables,
  indexJpegTexture,
  packJpegOnlyAcWords,
  writeJpegHuffmanTableWords,
} from '../../../src/shared/textures/jpeg/jpegIndexer.js';

function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

test('indexJpegTexture indexes real baseline 4:2:0, 4:2:2, and 4:4:4 JPEGs into GPU MCU layouts', async () => {
  const cases = [
    {
      file: 'tests/fixtures/textures/swatch32_420.jpg',
      sampling: '420',
      pw: 16,
      ph: 16,
      blocks: 6,
      gx: 2,
      gy: 2,
    },
    {
      file: 'tests/fixtures/textures/swatch32_422.jpg',
      sampling: '422',
      pw: 16,
      ph: 8,
      blocks: 4,
      gx: 2,
      gy: 4,
    },
    {
      file: 'tests/fixtures/textures/swatch32_444.jpg',
      sampling: '444',
      pw: 8,
      ph: 8,
      blocks: 3,
      gx: 4,
      gy: 4,
    },
  ] as const;

  for (const c of cases) {
    const raw = toArrayBuffer(await readFile(c.file));
    const indexed = indexJpegTexture(raw);
    assert.equal(indexed.width, 32);
    assert.equal(indexed.height, 32);
    assert.equal(indexed.sampling, c.sampling);
    assert.equal(indexed.mcuPixelWidth, c.pw);
    assert.equal(indexed.mcuPixelHeight, c.ph);
    assert.equal(indexed.blocksPerMcu, c.blocks);
    assert.equal(indexed.mcuGridWidth, c.gx);
    assert.equal(indexed.mcuGridHeight, c.gy);
    assert.ok(indexed.mcuIndex.length >= 1);
    assert.ok(indexed.onlyAcData.byteLength > 0);
    assert.equal(indexed.quantTables[0].length, 64);
    assert.equal(indexed.quantTables[1].length, 64);
    assert.equal(indexed.huffmanTables.length, 6);

    // Verify 8-bit fast LUT + packed table write + packed onlyAc words + zero-copy transferables
    const lut = buildJpegHuffmanFastLut(indexed.huffmanTables[3]);
    assert.equal(lut.length, 256);
    assert.ok(lut.some((entry) => (entry & 0x80000000) !== 0));

    const packedHuff = new Uint32Array(JPEG_HUFFMAN_TABLE_STRIDE);
    writeJpegHuffmanTableWords(packedHuff, 0, indexed.huffmanTables[3]);
    assert.equal(packedHuff[784], indexed.huffmanTables[3].valueCount);

    const acWords = packJpegOnlyAcWords(indexed.onlyAcData);
    assert.ok(acWords.length >= Math.ceil(indexed.onlyAcData.byteLength / 4));

    const xfers = collectIndexedJpegTransferables(indexed);
    assert.ok(xfers.length >= 6);
  }
});
