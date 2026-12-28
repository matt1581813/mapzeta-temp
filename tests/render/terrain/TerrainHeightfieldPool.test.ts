import assert from 'node:assert/strict';
import { it } from 'node:test';
import { Ellipsoid } from '@cesium/core';
import { GeographicTilingScheme } from '../../../src/shared/tiling/GeographicTilingScheme.js';
import { TerrainHeightfieldPool } from '../../../src/render/features/terrain/TerrainHeightfieldPool.js';
import { TERRAIN_NANITE_TILE_META_BYTES } from '../../../src/shared/terrain/TerrainNaniteContract.js';
import type { TerrainHeightGridData } from '../../../src/shared/heightfield/HeightfieldContract.js';

function makeGrid(width: number, heightVal: number): TerrainHeightGridData {
  const halo = 1;
  const stride = width + halo * 2;
  const relativeHeights = new Float32Array(stride * stride).fill(0);
  return {
    width,
    height: width,
    halo,
    rectangle: [0.1, 0.7, 0.11, 0.71],
    referenceHeight: heightVal,
    minimumHeight: heightVal,
    maximumHeight: heightVal,
    relativeHeights,
  };
}

it('allocates, uploads, LRU-evicts and cleanly destroys GPU height atlas slots', () => {
  const textureWrites: { readonly origin: readonly number[]; readonly size: readonly number[] }[] = [];
  const bufferWrites: { readonly offset: number; readonly size: number }[] = [];
  let releasedTextures = 0;
  let releasedBuffers = 0;

  const backend = {
    device: {
      queue: {
        writeTexture(dest: { origin: number[] }, _data: unknown, _layout: unknown, size: number[]) {
          textureWrites.push({ origin: [...dest.origin], size: [...size] });
        },
        writeBuffer(_buf: unknown, offset: number, _data: unknown, _dataOffset: number, size: number) {
          bufferWrites.push({ offset, size });
        },
      },
    },
    createTextureResource: (desc: unknown) => ({ kind: 'texture', desc }),
    createTextureView: (_tex: unknown, desc: unknown) => ({ kind: 'view', desc }),
    createBufferResource: (desc: unknown) => ({ kind: 'buffer', desc }),
    releaseTextureResource: () => {
      releasedTextures++;
    },
    releaseBufferResource: () => {
      releasedBuffers++;
    },
  };

  const ellipsoid = Ellipsoid.WGS84;
  const scheme = new GeographicTilingScheme({ ellipsoid });
  const pool = new TerrainHeightfieldPool(backend as never, ellipsoid, {
    maxSlots: 4,
    atlasTextureSize: 35,
  });

  const rect = scheme.tileXYToRectangle(100, 50, 8);
  pool.beginFrame();
  const s0 = pool.ingestTile('8/100/50', 8, rect, 20, makeGrid(33, 500));
  const s1 = pool.ingestTile('8/101/50', 8, rect, 20, makeGrid(33, 600));
  const s2 = pool.ingestTile('8/102/50', 8, rect, 20, makeGrid(33, 700));
  const s3 = pool.ingestTile('8/103/50', 8, rect, 20, makeGrid(33, 800));
  assert.equal(pool.residentCount, 4);
  assert.equal(new Set([s0, s1, s2, s3]).size, 4);
  assert.equal(textureWrites.length, 4);
  assert.equal(bufferWrites.length, 4);
  assert.equal(bufferWrites[0]!.size, TERRAIN_NANITE_TILE_META_BYTES);

  // Touch s0, s2, s3 on frame 2 so s1 is strictly LRU
  pool.beginFrame();
  assert.equal(pool.getSlot('8/100/50'), s0);
  assert.equal(pool.getSlot('8/102/50'), s2);
  assert.equal(pool.getSlot('8/103/50'), s3);

  // Ingesting a 5th tile must evict s1 and reuse its slot
  const s4 = pool.ingestTile('8/104/50', 8, rect, 20, makeGrid(65, 900));
  assert.equal(s4, s1);
  assert.equal(pool.getSlot('8/101/50'), -1);
  assert.equal(pool.residentCount, 4);
  // 65x65 grid downsampled to fit 35x35 atlas layer
  assert.deepEqual(textureWrites[4]!.size, [35, 35, 1]);

  pool.retireTile('8/100/50');
  assert.equal(pool.residentCount, 3);
  pool.destroy();
  assert.equal(releasedTextures, 1);
  assert.equal(releasedBuffers, 1);
});
