import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';

const PROJECT_ROOT = process.cwd();
const FORT_ROOT = path.join(PROJECT_ROOT, '.tmp', '.build', 'fort8k');
const RAW_DIR = path.join(FORT_ROOT, 'raw');
const OUT_DIR = path.join(FORT_ROOT, 'encoded');
const BENCH_ROOT = 'D:/3rdParty/texture_codec_bench';
const BC7ENC = path.join(BENCH_ROOT, 'repos/bc7enc_rdo/.tmp/.build/Release/bc7enc.exe');
const BASISU = path.join(BENCH_ROOT, 'repos/basis_universal/bin/basisu.exe');
const NTC_CLI = path.join(BENCH_ROOT, 'repos/RTXNTC_v0.10.1b/bin/windows-x64/ntc-cli.exe');

const MATERIALS = [
  { key: 'wall', matName: 'modular_fort_01_wall_1', rawPrefix: 'modular_fort_01_wall' },
  { key: 'trim', matName: 'modular_fort_01_trim_1', rawPrefix: 'modular_fort_01_trim' },
  { key: 'plaster', matName: 'modular_fort_01_plaster_1', rawPrefix: 'modular_fort_01_plaster' },
];

for (const sub of ['mips', 'dds', 'dds_zstd', 'ktx2_raw', 'ktx2_basisu', 'jpeg_mips', 'ntc', 'tmp_png']) {
  fs.mkdirSync(path.join(OUT_DIR, sub), { recursive: true });
}

// ============================================================================
// 1. Assemble FortCastle_8k.gltf: Complete symmetric 4-tower Colonial Stone Fortress
//    around local origin (0, 0, 0) using the 22 modular_fort_01 meshes.
//    All 3 native 8K PBR materials (wall_1, trim_1, plaster_1) are richly visible!
// ============================================================================
function assembleFortCastleGltf() {
  const srcPath = path.join(RAW_DIR, 'modular_fort_01_8k.gltf');
  const gltf = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
  const meshByName = new Map();
  for (const n of gltf.nodes) {
    if (n.mesh !== undefined) {
      meshByName.set(n.name, n.mesh);
    }
  }
  const mId = (name) => {
    const id = meshByName.get(name);
    if (id === undefined) throw new Error(`Missing mesh node: ${name}`);
    return id;
  };

  // Quaternion helper for Y-axis rotation in glTF (right-handed Y-up)
  const rotY = (deg) => {
    const r = (deg * Math.PI) / 360;
    return [0, Math.sin(r), 0, Math.cos(r)];
  };

  // Module reference sizes (from glTF local bounds):
  //   tower_round:            centered [-7.92..+7.92] x [0..13.5] x [-7.92..+7.92]
  //   wall_thin_gate_01:      x:[0..2.55], y:[0..8.62], z:[0..7.41]  (outer face +X / -X)
  //   wall_thin_straight_04:  x:[0..2.55], y:[0..8.61], z:[0..7.41]
  //   wall_thin_straight_01:  x:[0..2.55], y:[0..8.61], z:[0..14.82]
  //   wall_thick_straight_01: x:[0..4.17], y:[0..8.53], z:[0..14.56]
  //   wall_walkway_straight_01: x:[0..3.37], y:[0..7.53], z:[0..14.56] (wall_1 + trim_1 + plaster_1!)
  //   wall_stairs_straight_01:  x:[0..3.54], y:[0..7.53], z:[0..14.82]
  const placements = [
    // 4 Grand Corner Round Watchtowers (13.5m high)
    { name: 'Tower_SE', mesh: mId('modular_fort_01_tower_round'), translation: [17.5, 0, 17.5], rotation: rotY(0) },
    { name: 'Tower_NE', mesh: mId('modular_fort_01_tower_round'), translation: [17.5, 0, -17.5], rotation: rotY(90) },
    { name: 'Tower_NW', mesh: mId('modular_fort_01_tower_round'), translation: [-17.5, 0, -17.5], rotation: rotY(180) },
    { name: 'Tower_SW', mesh: mId('modular_fort_01_tower_round'), translation: [-17.5, 0, 17.5], rotation: rotY(270) },

    // Front (+X) Curtain Wall: Central Arched Gatehouse + Flank Thin Walls
    { name: 'East_Gate', mesh: mId('modular_fort_01_wall_thin_gate_01'), translation: [15.5, 0, -3.705] },
    { name: 'East_Wall_N', mesh: mId('modular_fort_01_wall_thin_straight_04'), translation: [15.5, 0, -11.115] },
    { name: 'East_Wall_S', mesh: mId('modular_fort_01_wall_thin_straight_04'), translation: [15.5, 0, 3.705] },

    // Prominent Vaulted Plaster Gallery right along the South (+Z) exterior flank & courtyard (showcases 8K plaster_1!)
    { name: 'South_Wall_Outer', mesh: mId('modular_fort_01_wall_thick_straight_01'), translation: [-7.28, 0, 18.2], rotation: rotY(90) },
    { name: 'South_Wall_E', mesh: mId('modular_fort_01_wall_thin_straight_04'), translation: [7.28, 0, 17.6], rotation: rotY(90) },
    { name: 'South_Wall_W', mesh: mId('modular_fort_01_wall_thin_straight_04'), translation: [-14.69, 0, 17.6], rotation: rotY(90) },
    // Exterior vaulted plaster arcade facing +X/+Z sun so 8K plaster peeling is hero-visible right beside the gate!
    { name: 'East_Plaster_Gallery_N', mesh: mId('modular_fort_01_wall_walkway_straight_01'), translation: [12.15, 0, -14.56] },
    { name: 'East_Plaster_Gallery_S', mesh: mId('modular_fort_01_wall_walkway_straight_01'), translation: [12.15, 0, 0.0] },
    // South courtyard vaulted plaster arcade + stone stairs
    { name: 'South_Plaster_Gallery', mesh: mId('modular_fort_01_wall_walkway_straight_01'), translation: [-7.28, 0, 14.8], rotation: rotY(90) },
    { name: 'East_Courtyard_Stairs', mesh: mId('modular_fort_01_wall_stairs_straight_01'), translation: [8.6, 0, -7.41] },

    // North (-Z) Thick Bastion Curtain Wall + Plaster Arcade
    { name: 'North_Wall_Main', mesh: mId('modular_fort_01_wall_thick_straight_02'), translation: [7.28, 0, -18.2], rotation: rotY(-90) },
    { name: 'North_Wall_E', mesh: mId('modular_fort_01_wall_thin_straight_04'), translation: [14.69, 0, -17.6], rotation: rotY(-90) },
    { name: 'North_Wall_W', mesh: mId('modular_fort_01_wall_thin_straight_04'), translation: [-7.28, 0, -17.6], rotation: rotY(-90) },
    { name: 'North_Plaster_Gallery', mesh: mId('modular_fort_01_wall_walkway_straight_01'), translation: [7.28, 0, -14.8], rotation: rotY(-90) },

    // West (-X) Rear Keep Curtain Wall + Central Keep Gate
    { name: 'West_Wall_N', mesh: mId('modular_fort_01_wall_thick_straight_01'), translation: [-15.5, 0, 0.0], rotation: rotY(180) },
    { name: 'West_Wall_S', mesh: mId('modular_fort_01_wall_thick_straight_02'), translation: [-15.5, 0, 14.56], rotation: rotY(180) },
    { name: 'West_Plaster_Gallery', mesh: mId('modular_fort_01_wall_walkway_straight_01'), translation: [-12.15, 0, 7.28], rotation: rotY(180) },
    { name: 'West_Stairs', mesh: mId('modular_fort_01_wall_stairs_straight_01'), translation: [-8.6, 0, 7.41], rotation: rotY(180) },

    // Inner Central Keep Watchtower + Plaster Arch Courtyard Pavilion (makes hero & close-ups ultra dramatic!)
    { name: 'Keep_Center_Plaster_E', mesh: mId('modular_fort_01_wall_walkway_straight_01'), translation: [2.2, 0, -7.28] },
    { name: 'Keep_Center_Plaster_W', mesh: mId('modular_fort_01_wall_walkway_straight_01'), translation: [-2.2, 0, 7.28], rotation: rotY(180) },
  ];

  // Rewrite scene nodes & point buffer URI to local modular_fort_01.bin
  gltf.nodes = placements;
  gltf.scenes = [{ name: 'FortCastle8k', nodes: placements.map((_, i) => i) }];
  gltf.scene = 0;
  // Keep original buffer URI referencing raw/modular_fort_01.bin (copy .bin next to FortCastle_8k.gltf)
  fs.copyFileSync(path.join(RAW_DIR, 'modular_fort_01.bin'), path.join(FORT_ROOT, 'modular_fort_01.bin'));
  const outGltf = path.join(FORT_ROOT, 'FortCastle_8k.gltf');
  fs.writeFileSync(outGltf, JSON.stringify(gltf, null, 2));
  console.log(`[assembled] ${outGltf} (${placements.length} fortress modules, 3 native 8K PBR materials)`);
}

// ============================================================================
// 2. Generate Mip Pyramids (WebP 8192..256 + temp PNGs for BC7/BC5 + JPEG mips 1024..64)
//    using Python Pillow with ThreadPoolExecutor across all 9 channels!
// ============================================================================
function generateImagePyramids() {
  const pyScript = `
import os, sys, concurrent.futures
from PIL import Image
Image.MAX_IMAGE_PIXELS = None

raw_tex = sys.argv[1]
out_dir = sys.argv[2]

jobs = []
for key in ['wall', 'trim', 'plaster']:
    for role, suffix in [('diff', 'diff_8k.jpg'), ('arm', 'arm_8k.jpg'), ('nor', 'nor_gl_8k.jpg')]:
        src = os.path.join(raw_tex, f'modular_fort_01_{key}_{suffix}')
        jobs.append((key, role, src))

def process_one(job):
    key, role, src = job
    mip_dir = os.path.join(out_dir, 'mips', f'{key}_{role}')
    png_dir = os.path.join(out_dir, 'tmp_png', f'{key}_{role}')
    os.makedirs(mip_dir, exist_ok=True)
    os.makedirs(png_dir, exist_ok=True)

    # Check if final mip5 webp + 4px png already exist
    sentinel = os.path.join(mip_dir, 'mip5.webp')
    png_sentinel = os.path.join(png_dir, 'mip11.png')
    jpeg_done = role != 'diff' or os.path.exists(os.path.join(out_dir, 'jpeg_mips', f'{key}_m4.jpg'))
    if os.path.exists(sentinel) and os.path.exists(png_sentinel) and jpeg_done:
        return f'[cached] {key}_{role}'

    img = Image.open(src).convert('RGB')
    assert img.width == 8192 and img.height == 8192, f'Expected 8192x8192, got {img.size}'

    # Generate 12 mip levels: 0=8192, 1=4096, 2=2048, 3=1024, 4=512, 5=256, ..., 11=4
    cur = img
    for m in range(12):
        dim = 8192 >> m
        if m > 0:
            cur = cur.resize((dim, dim), Image.Resampling.LANCZOS)
        png_path = os.path.join(png_dir, f'mip{m}.png')
        if not os.path.exists(png_path):
            cur.save(png_path, compress_level=1)
        if m <= 5:
            webp_path = os.path.join(mip_dir, f'mip{m}.webp')
            if not os.path.exists(webp_path):
                q = 84 if m == 0 else 86
                cur.save(webp_path, 'WEBP', quality=q, method=3)
        # Progressive JPEG mip chain (1024..64) for jpeg_textures albedo mode
        if role == 'diff' and 3 <= m <= 7:
            jm = m - 3
            jpath = os.path.join(out_dir, 'jpeg_mips', f'{key}_m{jm}.jpg')
            if not os.path.exists(jpath):
                cur.save(jpath, 'JPEG', quality=88, subsampling=2, optimize=False, progressive=False)
    return f'[pyramids] {key}_{role} (8192..4)'

with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
    for msg in ex.map(process_one, jobs):
        print(msg, flush=True)
`;
  const pyFile = path.join(FORT_ROOT, 'gen_pyramids.py');
  fs.writeFileSync(pyFile, pyScript);
  execFileSync('python', [pyFile, path.join(RAW_DIR, 'textures'), OUT_DIR], { stdio: 'inherit' });
}

// ============================================================================
// 3. Encode Native 8K BC7+BC5 DDS Mip Chain (m0=8192 .. m4=512 + tail256=256..4)
//    plus DX10 sRGB patching, Zstd supercompression, KTX2 Raw+Zstd, & KTX2 BasisU!
// ============================================================================
function patchDdsDx10Format(buf, dxgiFormat) {
  const out = Buffer.from(buf);
  const fourCC = out.toString('ascii', 84, 88);
  if (fourCC === 'DX10') {
    out.writeUInt32LE(dxgiFormat, 128);
  }
  return out;
}

function buildMultiMipDds(dxgiFormat, width, height, levelPayloads) {
  const hdr = Buffer.alloc(148);
  hdr.write('DDS ', 0, 'ascii');
  hdr.writeUInt32LE(124, 4);
  hdr.writeUInt32LE(0x1 | 0x2 | 0x4 | 0x1000 | 0x20000 | 0x80000, 8);
  hdr.writeUInt32LE(height, 12);
  hdr.writeUInt32LE(width, 16);
  hdr.writeUInt32LE(levelPayloads[0].byteLength, 20);
  hdr.writeUInt32LE(0, 24);
  hdr.writeUInt32LE(levelPayloads.length, 28);
  hdr.writeUInt32LE(32, 76);
  hdr.writeUInt32LE(0x4, 80);
  hdr.write('DX10', 84, 'ascii');
  hdr.writeUInt32LE(0x8 | 0x1000 | 0x400000, 108);
  hdr.writeUInt32LE(dxgiFormat, 128);
  hdr.writeUInt32LE(3, 132); // TEXTURE2D
  hdr.writeUInt32LE(0, 136);
  hdr.writeUInt32LE(1, 140);
  hdr.writeUInt32LE(0, 144);
  return Buffer.concat([hdr, ...levelPayloads]);
}

function buildKtx2RawZstd(vkFormat, width, height, levelPayloads) {
  const levelCount = levelPayloads.length;
  const zstdLevels = levelPayloads.map((p) => zlib.zstdCompressSync(p, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 } }));
  const headerSize = 80;
  const levelIndexSize = levelCount * 24;
  const headerBuf = Buffer.alloc(headerSize + levelIndexSize);
  Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]).copy(headerBuf, 0);
  headerBuf.writeUInt32LE(vkFormat, 12);
  headerBuf.writeUInt32LE(1, 16);
  headerBuf.writeUInt32LE(width, 20);
  headerBuf.writeUInt32LE(height, 24);
  headerBuf.writeUInt32LE(0, 28);
  headerBuf.writeUInt32LE(0, 32);
  headerBuf.writeUInt32LE(1, 36);
  headerBuf.writeUInt32LE(levelCount, 40);
  headerBuf.writeUInt32LE(2, 44); // Zstandard supercompression

  let offset = headerSize + levelIndexSize;
  for (let i = 0; i < levelCount; i++) {
    const idxOff = headerSize + i * 24;
    headerBuf.writeBigUInt64LE(BigInt(offset), idxOff);
    headerBuf.writeBigUInt64LE(BigInt(zstdLevels[i].byteLength), idxOff + 8);
    headerBuf.writeBigUInt64LE(BigInt(levelPayloads[i].byteLength), idxOff + 16);
    offset += zstdLevels[i].byteLength;
  }
  return Buffer.concat([headerBuf, ...zstdLevels]);
}

function encodeDdsAndKtx2() {
  const ddsDir = path.join(OUT_DIR, 'dds');
  const zstDir = path.join(OUT_DIR, 'dds_zstd');
  const ktxRawDir = path.join(OUT_DIR, 'ktx2_raw');
  const ktxBasisuDir = path.join(OUT_DIR, 'ktx2_basisu');

  for (const { key } of MATERIALS) {
    for (const role of ['diff', 'arm', 'nor']) {
      const isNormal = role === 'nor';
      const isSrgb = role === 'diff';
      const dxgi = isNormal ? 83 /* BC5_UNORM */ : isSrgb ? 99 /* BC7_UNORM_SRGB */ : 98 /* BC7_UNORM */;
      const vkFmt = isNormal ? 141 /* BC5_UNORM */ : isSrgb ? 146 /* BC7_SRGB */ : 145 /* BC7_UNORM */;
      const pngDir = path.join(OUT_DIR, 'tmp_png', `${key}_${role}`);

      // 1. Encode individual BC7/BC5 mips m0(8192) .. m11(4)
      const levelPayloads = [];
      for (let m = 0; m < 12; m++) {
        const ddsMipPath = path.join(ddsDir, `rdo_${key}_${role}_m${m}.dds`);
        if (!fs.existsSync(ddsMipPath)) {
          const pngIn = path.join(pngDir, `mip${m}.png`);
          // Fast high-quality RDO-BC7 (-u1 -e -z1.5) or BC5 (-5) across 32 threads!
          const args = isNormal
            ? ['-q', '-5', '-g', pngIn, ddsMipPath]
            : ['-q', '-u1', '-e', '-z1.5', '-g', pngIn, ddsMipPath];
          const t0 = Date.now();
          execFileSync(BC7ENC, args, { stdio: 'ignore' });
          const raw = fs.readFileSync(ddsMipPath);
          const patched = patchDdsDx10Format(raw, dxgi);
          fs.writeFileSync(ddsMipPath, patched);
          if (m <= 2) {
            console.log(`[bc] rdo_${key}_${role}_m${m}.dds (${8192 >> m}px in ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
          }
        }
        const buf = fs.readFileSync(ddsMipPath);
        const hdrLen = buf.toString('ascii', 84, 88) === 'DX10' ? 148 : 128;
        levelPayloads.push(buf.subarray(hdrLen));
      }

      // 2. Pack tail256 DDS + Zstd + KTX2 Raw+Zstd (256..4 = mips 5..11) for SVT & Nanite 256px tail
      const tail256Dds = buildMultiMipDds(dxgi, 256, 256, levelPayloads.slice(5));
      const tail256Path = path.join(ddsDir, `rdo_${key}_${role}_tail256.dds`);
      if (!fs.existsSync(tail256Path)) {
        fs.writeFileSync(tail256Path, tail256Dds);
      }
      const tail256ZstPath = path.join(zstDir, `${key}_${role}_256.dds.zst`);
      if (!fs.existsSync(tail256ZstPath)) {
        fs.writeFileSync(
          tail256ZstPath,
          zlib.zstdCompressSync(tail256Dds, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 } })
        );
      }
      const tail256KtxPath = path.join(ktxRawDir, `${key}_${role}_256.ktx2`);
      if (!fs.existsSync(tail256KtxPath)) {
        fs.writeFileSync(tail256KtxPath, buildKtx2RawZstd(vkFmt, 256, 256, levelPayloads.slice(5)));
      }
      const basisu256Path = path.join(ktxBasisuDir, `${key}_${role}_256.ktx2`);
      if (!fs.existsSync(basisu256Path)) {
        const png256 = path.join(pngDir, 'mip5.png');
        const args = [
          '-ktx2',
          '-uastc',
          '-uastc_level',
          '1',
          '-uastc_rdo_l',
          '1.0',
          '-mipmap',
          ...(isNormal ? ['-linear', '-normal_map', '-separate_rg_to_color_alpha'] : isSrgb ? [] : ['-linear']),
          '-output_file',
          basisu256Path,
          png256,
        ];
        execFileSync(BASISU, args, { stdio: 'ignore' });
      }

      // 3. Pack 512px..4 tail DDS + Zstd + KTX2 Raw+Zstd (for SVT guaranteed 512px tail)
      const tail512Dds = buildMultiMipDds(dxgi, 512, 512, levelPayloads.slice(4));
      const tail512ZstPath = path.join(zstDir, `${key}_${role}_512.dds.zst`);
      if (!fs.existsSync(tail512ZstPath)) {
        fs.writeFileSync(
          tail512ZstPath,
          zlib.zstdCompressSync(tail512Dds, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 } })
        );
      }
      const tail512KtxPath = path.join(ktxRawDir, `${key}_${role}_512.ktx2`);
      if (!fs.existsSync(tail512KtxPath)) {
        fs.writeFileSync(tail512KtxPath, buildKtx2RawZstd(vkFmt, 512, 512, levelPayloads.slice(4)));
      }

      // 4. Pack FULL 8K..4 DDS + `.dds.zst` + KTX2 Raw+Zstd (for ordinary glTF whole-8K comparison!)
      const full8kDdsPath = path.join(ddsDir, `${key}_${role}_8k_full.dds`);
      if (!fs.existsSync(full8kDdsPath)) {
        fs.writeFileSync(full8kDdsPath, buildMultiMipDds(dxgi, 8192, 8192, levelPayloads));
      }
      const full8kZstPath = path.join(zstDir, `${key}_${role}_8k_full.dds.zst`);
      if (!fs.existsSync(full8kZstPath)) {
        const ddsBytes = fs.readFileSync(full8kDdsPath);
        fs.writeFileSync(
          full8kZstPath,
          zlib.zstdCompressSync(ddsBytes, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 3 } })
        );
      }
      const full8kKtxPath = path.join(ktxRawDir, `${key}_${role}_8k_full.ktx2`);
      if (!fs.existsSync(full8kKtxPath)) {
        fs.writeFileSync(full8kKtxPath, buildKtx2RawZstd(vkFmt, 8192, 8192, levelPayloads));
      }

      // 5. Pack 512px KTX2 BasisU UASTC+Zstd tail AND 2048px whole-mip KTX2 BasisU (fast encoding, clean transcode!)
      const basisu512Path = path.join(ktxBasisuDir, `${key}_${role}_512.ktx2`);
      if (!fs.existsSync(basisu512Path)) {
        const png512 = path.join(pngDir, 'mip4.png');
        const args = [
          '-ktx2',
          '-uastc',
          '-uastc_level',
          '1',
          '-uastc_rdo_l',
          '1.0',
          '-mipmap',
          ...(isNormal ? ['-linear', '-normal_map', '-separate_rg_to_color_alpha'] : isSrgb ? [] : ['-linear']),
          '-output_file',
          basisu512Path,
          png512,
        ];
        execFileSync(BASISU, args, { stdio: 'ignore' });
      }
      const basisu2kPath = path.join(ktxBasisuDir, `${key}_${role}_2k.ktx2`);
      if (!fs.existsSync(basisu2kPath)) {
        const png2k = path.join(pngDir, 'mip2.png');
        const args = [
          '-ktx2',
          '-uastc',
          '-uastc_level',
          '0',
          '-uastc_rdo_l',
          '1.2',
          '-mipmap',
          ...(isNormal ? ['-linear', '-normal_map', '-separate_rg_to_color_alpha'] : isSrgb ? [] : ['-linear']),
          '-output_file',
          basisu2kPath,
          png2k,
        ];
        execFileSync(BASISU, args, { stdio: 'ignore' });
      }
      console.log(`[done] ${key}_${role} (8K DDS/Zstd/KTX2/BasisU)`);
    }
  }
}

// ============================================================================
// 4. Encode Native 8K NV NTC (RTX 4080 GPU-accelerated, bpp=4.0, 14 color mips!)
// ============================================================================
function encodeNtc8k() {
  const forceNtc = process.argv.includes('--reencode-ntc');
  const ntcDir = path.join(OUT_DIR, 'ntc');
  for (const { key, rawPrefix } of MATERIALS) {
    const outFile = path.join(ntcDir, `${key}.ntc`);
    if (!forceNtc && fs.existsSync(outFile) && fs.statSync(outFile).size > 100000) {
      console.log(`[cached] ${key}.ntc (${(fs.statSync(outFile).size / 1048576).toFixed(2)} MiB)`);
      continue;
    }
    const manifestPath = path.join(ntcDir, `${key}_manifest.json`);
    const manifest = {
      textures: [
        {
          fileName: path.join(RAW_DIR, 'textures', `${rawPrefix}_diff_8k.jpg`),
          name: 'Albedo',
          isSRGB: true,
          bcFormat: 'BC7',
          semantics: { Albedo: 'RGB' },
        },
        {
          fileName: path.join(RAW_DIR, 'textures', `${rawPrefix}_arm_8k.jpg`),
          name: 'ARM',
          isSRGB: false,
          bcFormat: 'BC7',
          semantics: { Occlusion: 'R', Roughness: 'G', Metalness: 'B' },
        },
        {
          fileName: path.join(RAW_DIR, 'textures', `${rawPrefix}_nor_gl_8k.jpg`),
          name: 'Normal',
          isSRGB: false,
          bcFormat: 'BC5',
          semantics: { Normal: 'RG' },
        },
      ],
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const t0 = Date.now();
    console.log(`[ntc] Encoding native 8K ${key}.ntc on RTX GPU (bpp=4.0, default full training steps)...`);
    const out = execFileSync(
      NTC_CLI,
      [manifestPath, '-c', '-g', '-b', '4.0', '--gdeflate=none', '--randomSeed=42', '-o', outFile],
      { cwd: ntcDir, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }
    );
    const tail = out
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .slice(-4)
      .join(' | ');
    console.log(
      `[ntc] ${key}.ntc ready (${(fs.statSync(outFile).size / 1048576).toFixed(2)} MiB in ${((Date.now() - t0) / 1000).toFixed(1)}s) :: ${tail}`
    );
  }
}

// ============================================================================
// 5. Write Nanite PBR 8K Manifest (`pbr_manifest.json`)
// ============================================================================
function writeNaniteManifest() {
  const materials = MATERIALS.map(({ key, matName, rawPrefix }) => {
    const buildChannel = (role, bcFmt, imgFmt) => {
      const entries = [];
      for (let m = 0; m <= 5; m++) {
        const dim = 8192 >> m;
        const bcFile = m === 5 ? `rdo_${key}_${role}_tail256.dds` : `rdo_${key}_${role}_m${m}.dds`;
        const bcPath = path.join(OUT_DIR, 'dds', bcFile);
        entries.push({
          mip: m,
          width: dim,
          height: dim,
          url: `/assets/fort8k/dds/${bcFile}`,
          format: bcFmt,
          byteLength: fs.statSync(bcPath).size,
        });
        const webpFile = `mip${m}.webp`;
        const webpPath = path.join(OUT_DIR, 'mips', `${key}_${role}`, webpFile);
        entries.push({
          mip: m,
          width: dim,
          height: dim,
          url: `/assets/fort8k/mips/${key}_${role}/${webpFile}`,
          format: imgFmt,
          byteLength: fs.statSync(webpPath).size,
        });
      }
      return entries;
    };
    const ntcPath = path.join(OUT_DIR, 'ntc', `${key}.ntc`);
    return {
      materialName: matName,
      albedo: buildChannel('diff', 'bc7-srgb', 'image-srgb'),
      arm: buildChannel('arm', 'bc7-linear', 'image-linear'),
      normal: buildChannel('nor', 'bc5-linear', 'image-linear'),
      fallbackAlbedoUrl: `/assets/fort8k/raw/textures/${rawPrefix}_diff_8k.jpg`,
      fallbackArmUrl: `/assets/fort8k/raw/textures/${rawPrefix}_arm_8k.jpg`,
      fallbackNormalUrl: `/assets/fort8k/raw/textures/${rawPrefix}_nor_gl_8k.jpg`,
      ntcUrl: `/assets/fort8k/ntc/${key}.ntc`,
      ntcByteLength: fs.existsSync(ntcPath) ? fs.statSync(ntcPath).size : 0,
      svtTileUrlTemplate: `/assets/fort8k/svt_tile?fmt=bc&mat=${key}&mip={mip}&tx={tx}&ty={ty}`,
      svtImageTileUrlTemplate: `/assets/fort8k/svt_tile?fmt=webp&mat=${key}&mip={mip}&tx={tx}&ty={ty}`,
      svtNtcTileUrlTemplate: `/assets/fort8k/svt_tile?fmt=ntc&mat=${key}&mip={mip}&tx={tx}&ty={ty}`,
    };
  });

  const manifestPath = path.join(FORT_ROOT, 'pbr_manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify({ version: 1, materials }, null, 2));
  console.log(`[manifest] ${manifestPath} written (${materials.length} native 8K PBR materials)`);
}

assembleFortCastleGltf();
generateImagePyramids();
encodeDdsAndKtx2();
encodeNtc8k();
writeNaniteManifest();
console.log('\n=== FortCastle_8k FULL 8K ASSET PIPELINE COMPLETE ===');
