import assert from 'node:assert/strict';
import test from 'node:test';
import {
  SVT_ATLAS_DIM,
  SVT_MAX_SLOTS,
  SVT_TILE_BC_PACKET_BYTES,
  SVT_TILE_PHYS,
  pickSvtPoolSideForSlots,
  pickSvtShrinkTargetSide,
  readSvtControlOptions,
  resolveSvtTileUrl,
  selectSvtPoolFormatForDevice,
} from '../../../src/shared/textures/SvtTypes.js';
import { readGltfPbrDescriptor } from '../../../src/shared/textures/GltfPbrDescriptor.js';

test('SvtTypes pool tiering, hardware pool selection, and tile URL resolution work accurately', () => {
  assert.equal(SVT_TILE_PHYS, 136);
  assert.equal(SVT_MAX_SLOTS, 576);
  assert.equal(SVT_ATLAS_DIM, 3264);
  assert.equal(SVT_TILE_BC_PACKET_BYTES, 55488);

  // Dynamic grow tiers: [0, 8, 12, 16, 24]
  assert.equal(pickSvtPoolSideForSlots(0), 0);
  assert.equal(pickSvtPoolSideForSlots(1), 8);
  assert.equal(pickSvtPoolSideForSlots(64), 8);
  assert.equal(pickSvtPoolSideForSlots(65), 12);
  assert.equal(pickSvtPoolSideForSlots(144), 12);
  assert.equal(pickSvtPoolSideForSlots(145), 16);
  assert.equal(pickSvtPoolSideForSlots(257), 24);
  assert.equal(pickSvtPoolSideForSlots(999), 24);

  // Shrink tiers with 0.72 headroom ratio
  assert.equal(pickSvtShrinkTargetSide(0), 0);
  assert.equal(pickSvtShrinkTargetSide(40), 8); // 64 * 0.72 = 46
  assert.equal(pickSvtShrinkTargetSide(50), 12); // > 46, <= 103
  assert.equal(pickSvtShrinkTargetSide(120), 16); // <= 184
  assert.equal(pickSvtShrinkTargetSide(200), 24);

  // Hardware-adaptive pool format selection
  assert.equal(selectSvtPoolFormatForDevice('image', { bc: true, astc: false, etc2: false }), 'rgba8');
  assert.equal(selectSvtPoolFormatForDevice('dds-zstd', { bc: true, astc: false, etc2: false }), 'bc7-bc5');
  assert.equal(selectSvtPoolFormatForDevice('dds-zstd', { bc: false, astc: true, etc2: false }), 'rgba8');
  assert.equal(selectSvtPoolFormatForDevice('ktx2-basisu', { bc: true, astc: true, etc2: true }), 'bc7-bc5');
  assert.equal(selectSvtPoolFormatForDevice('ktx2-basisu', { bc: false, astc: true, etc2: true }), 'astc');
  assert.equal(selectSvtPoolFormatForDevice('ktx2-basisu', { bc: false, astc: false, etc2: true }), 'etc2');
  assert.equal(selectSvtPoolFormatForDevice('ktx2-basisu', { bc: false, astc: false, etc2: false }), 'rgba8');

  // Tile URL template expansion (literal & URL-encoded braces from `new URL()`)
  assert.equal(
    resolveSvtTileUrl('/svt/dds/{role}_m{mip}_{x}_{y}.dds.zst', 0, 12, 7, 'diff'),
    '/svt/dds/diff_m0_12_7.dds.zst'
  );
  assert.equal(
    resolveSvtTileUrl(
      new URL('/svt/dds/brick_{role}_m{mip}_{x}_{y}.dds.zst', 'http://127.0.0.1:8898/').href,
      1,
      4,
      9,
      'nor'
    ),
    'http://127.0.0.1:8898/svt/dds/brick_nor_m1_4_9.dds.zst'
  );
  assert.equal(resolveSvtTileUrl('/svt/bc/m{mip}_{x}_{y}.bin', 2, 3, 5), '/svt/bc/m2_3_5.bin');

  // Control validation
  assert.deepEqual(readSvtControlOptions({ heatmapOverlay: true, paused: false, clearPool: true }), {
    heatmapOverlay: true,
    paused: false,
    clearPool: true,
  });
  assert.throws(() => readSvtControlOptions({ heatmapOverlay: 1 }), TypeError);

  // gltfPbr descriptor admits SVT options & override templates
  const desc = readGltfPbrDescriptor({
    textureMode: 'svt',
    svt: { enabled: true, tileCodec: 'ktx2-basisu', heatmapOverlay: true },
    materialOverrides: [
      {
        materialName: 'brick',
        codec: 'svt',
        svtTileCodec: 'ktx2-basisu',
        svtTileUrlTemplate: '/svt/basisu/brick_{role}_m{mip}_{x}_{y}.ktx2',
        albedoUrl: '/tail/brick_diff.ktx2',
      },
    ],
  });
  assert.equal(desc.svt?.enabled, true);
  assert.equal(desc.svt?.tileCodec, 'ktx2-basisu');
  assert.equal(
    desc.materialOverrides?.[0]?.svtTileUrlTemplate,
    '/svt/basisu/brick_{role}_m{mip}_{x}_{y}.ktx2'
  );
});
