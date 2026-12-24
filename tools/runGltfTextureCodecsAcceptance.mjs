import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const PROJECT_ROOT = process.cwd();
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const EXAMPLE_DIR = path.join(PROJECT_ROOT, 'examples', 'gltfTextureCodecs');
const DERIVED_DIR = path.join(PROJECT_ROOT, '.tmp', '.build', 'gltf-codec-assets');
const FORT8K_DIR = path.join(PROJECT_ROOT, '.tmp', '.build', 'fort8k');
const FORT8K_ENCODED_DIR = path.join(FORT8K_DIR, 'encoded');
const BENCH_ROOT = 'D:/3rdParty/texture_codec_bench';
const FACTORY_MODEL_DIR = path.join(BENCH_ROOT, 'models', 'modular_factory_facade');
const FACTORY_RESULTS_DIR = path.join(BENCH_ROOT, 'results', 'factory_building_4k');
const BASISU_EXE = path.join(BENCH_ROOT, 'repos', 'basis_universal', 'bin', 'basisu.exe');
const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const ARTIFACT_DIR =
  process.env.MAPZETA_GLTF_OUT_DIR ??
  'C:/Users/matt/.gemini/antigravity/brain/5a25b2ad-935e-4f53-a8e9-b21a1b5ba2f3';

const MATERIALS = ['brick', 'doors', 'garage', 'trim_01', 'windows'];
const ROLES = [
  { role: 'diff', dxgi: 99, vkFormat: 146, srgb: true }, // BC7 sRGB
  { role: 'arm', dxgi: 98, vkFormat: 145, srgb: false }, // BC7 linear
  { role: 'nor', dxgi: 83, vkFormat: 141, srgb: false }, // BC5 linear
];

const KTX2_IDENTIFIER = Buffer.from([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.gltf': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.wbin': 'application/octet-stream',
  '.dds': 'application/octet-stream',
  '.zst': 'application/octet-stream',
  '.ktx2': 'application/octet-stream',
  '.ntc': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

function readSingleMipDdsRawPayload(filePath) {
  const buf = fs.readFileSync(filePath);
  const fourCC = buf.readUInt32LE(84);
  const hdrLen = fourCC === 0x30315844 ? 148 : 128;
  return buf.subarray(hdrLen);
}

function buildMultiMipDds(width, height, dxgiFormat, mipPayloads) {
  const totalPayload = mipPayloads.reduce((acc, b) => acc + b.length, 0);
  const out = Buffer.alloc(148 + totalPayload);
  out.writeUInt32LE(0x20534444, 0); // 'DDS '
  out.writeUInt32LE(124, 4);
  out.writeUInt32LE(0x1 | 0x2 | 0x4 | 0x1000 | 0x20000 | 0x80000, 8);
  out.writeUInt32LE(height, 12);
  out.writeUInt32LE(width, 16);
  out.writeUInt32LE(mipPayloads[0].length, 20);
  out.writeUInt32LE(mipPayloads.length, 28);
  out.writeUInt32LE(32, 76);
  out.writeUInt32LE(0x4, 80); // DDPF_FOURCC
  out.writeUInt32LE(0x30315844, 84); // 'DX10'
  out.writeUInt32LE(0x401008, 108);
  out.writeUInt32LE(dxgiFormat, 128);
  out.writeUInt32LE(3, 132); // TEXTURE2D
  out.writeUInt32LE(1, 140); // arraySize
  let off = 148;
  for (const p of mipPayloads) {
    p.copy(out, off);
    off += p.length;
  }
  return out;
}

function buildRawKtx2Zstd(width, height, vkFormat, mipPayloads) {
  const compressedLevels = mipPayloads.map((raw) => ({
    rawLen: raw.length,
    comp: zlib.zstdCompressSync(raw, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 4 } }),
  }));
  const levelCount = compressedLevels.length;
  const headerAndIndex = 80 + levelCount * 24;
  let totalSize = headerAndIndex;
  const offsets = [];
  for (const lv of compressedLevels) {
    offsets.push(totalSize);
    totalSize += lv.comp.length;
  }
  const out = Buffer.alloc(totalSize);
  KTX2_IDENTIFIER.copy(out, 0);
  out.writeUInt32LE(vkFormat, 12);
  out.writeUInt32LE(1, 16); // typeSize
  out.writeUInt32LE(width, 20);
  out.writeUInt32LE(height, 24);
  out.writeUInt32LE(0, 28);
  out.writeUInt32LE(0, 32);
  out.writeUInt32LE(1, 36); // faceCount
  out.writeUInt32LE(levelCount, 40);
  out.writeUInt32LE(2, 44); // KTX2_SUPERCOMPRESSION_ZSTD
  for (let i = 0; i < levelCount; i++) {
    const off = 80 + i * 24;
    out.writeBigUInt64LE(BigInt(offsets[i]), off);
    out.writeBigUInt64LE(BigInt(compressedLevels[i].comp.length), off + 8);
    out.writeBigUInt64LE(BigInt(compressedLevels[i].rawLen), off + 16);
    compressedLevels[i].comp.copy(out, offsets[i]);
  }
  return out;
}

function prepareDerivedAssets() {
  const ddsOut = path.join(DERIVED_DIR, 'dds');
  const ddsZstdOut = path.join(DERIVED_DIR, 'dds_zstd');
  const ddsZstd512Out = path.join(DERIVED_DIR, 'dds_zstd_512');
  const ddsZstd256Out = path.join(DERIVED_DIR, 'dds_zstd_256');
  const ktx2RawOut = path.join(DERIVED_DIR, 'ktx2_raw');
  const ktx2Raw512Out = path.join(DERIVED_DIR, 'ktx2_raw_512');
  const ktx2Raw256Out = path.join(DERIVED_DIR, 'ktx2_raw_256');
  const ktx2BasisuOut = path.join(DERIVED_DIR, 'ktx2_basisu');
  const ktx2Basisu256Out = path.join(DERIVED_DIR, 'ktx2_basisu_256');
  const jpegOut = path.join(DERIVED_DIR, 'jpeg_mips');
  const tmpPng = path.join(DERIVED_DIR, 'tmp_png');
  const tmpPng256 = path.join(DERIVED_DIR, 'tmp_png_256');
  const svtBasisuCacheDir = path.join(DERIVED_DIR, 'svt_basisu_tiles');
  for (const d of [
    ddsOut,
    ddsZstdOut,
    ddsZstd512Out,
    ddsZstd256Out,
    ktx2RawOut,
    ktx2Raw512Out,
    ktx2Raw256Out,
    ktx2BasisuOut,
    ktx2Basisu256Out,
    jpegOut,
    tmpPng,
    tmpPng256,
    svtBasisuCacheDir,
  ]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const ddsSrcDir = path.join(FACTORY_RESULTS_DIR, 'dds');
  for (const mat of MATERIALS) {
    for (const { role, dxgi, vkFormat } of ROLES) {
      const ddsFile = path.join(ddsOut, `${mat}_${role}.dds`);
      const zstFile = path.join(ddsZstdOut, `${mat}_${role}.dds.zst`);
      const ktxRawFile = path.join(ktx2RawOut, `${mat}_${role}.ktx2`);
      const zst512File = path.join(ddsZstd512Out, `${mat}_${role}.dds.zst`);
      const ktx512File = path.join(ktx2Raw512Out, `${mat}_${role}.ktx2`);
      const zst256File = path.join(ddsZstd256Out, `${mat}_${role}.dds.zst`);
      const ktx256File = path.join(ktx2Raw256Out, `${mat}_${role}.ktx2`);

      if (
        !fs.existsSync(ddsFile) ||
        !fs.existsSync(zstFile) ||
        !fs.existsSync(ktxRawFile) ||
        !fs.existsSync(zst512File) ||
        !fs.existsSync(ktx512File) ||
        !fs.existsSync(zst256File) ||
        !fs.existsSync(ktx256File)
      ) {
        const mipPayloads1k = [];
        for (let m = 2; m <= 10; m++) {
          mipPayloads1k.push(readSingleMipDdsRawPayload(path.join(ddsSrcDir, `rdo_${mat}_${role}_m${m}.dds`)));
        }
        const multiDds = buildMultiMipDds(1024, 1024, dxgi, mipPayloads1k);
        fs.writeFileSync(ddsFile, multiDds);
        fs.writeFileSync(
          zstFile,
          zlib.zstdCompressSync(multiDds, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 } })
        );
        fs.writeFileSync(ktxRawFile, buildRawKtx2Zstd(1024, 1024, vkFormat, mipPayloads1k));

        // 512px legacy SVT tail (mips 3..10 = 512 -> 4px)
        const mipPayloads512 = mipPayloads1k.slice(1);
        const tail512Dds = buildMultiMipDds(512, 512, dxgi, mipPayloads512);
        fs.writeFileSync(
          zst512File,
          zlib.zstdCompressSync(tail512Dds, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 } })
        );
        fs.writeFileSync(ktx512File, buildRawKtx2Zstd(512, 512, vkFormat, mipPayloads512));

        // 256px guaranteed SVT tail (mips 4..10 = 256 -> 4px)
        const mipPayloads256 = mipPayloads1k.slice(2);
        const tail256Dds = buildMultiMipDds(256, 256, dxgi, mipPayloads256);
        fs.writeFileSync(
          zst256File,
          zlib.zstdCompressSync(tail256Dds, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 } })
        );
        fs.writeFileSync(ktx256File, buildRawKtx2Zstd(256, 256, vkFormat, mipPayloads256));
      }
    }
  }

  // Ensure Fort8K 256px SVT tails (.dds.zst / ktx2_raw / ktx2_basisu) exist alongside 512px tails
  const fortDdsDir = path.join(FORT8K_ENCODED_DIR, 'dds');
  const fortZstDir = path.join(FORT8K_ENCODED_DIR, 'dds_zstd');
  const fortKtxRawDir = path.join(FORT8K_ENCODED_DIR, 'ktx2_raw');
  const fortKtxBasisuDir = path.join(FORT8K_ENCODED_DIR, 'ktx2_basisu');
  if (fs.existsSync(fortDdsDir)) {
    for (const mat of ['wall', 'trim', 'plaster']) {
      for (const { role, dxgi, vkFormat, srgb } of ROLES) {
        const zst256 = path.join(fortZstDir, `${mat}_${role}_256.dds.zst`);
        const ktx256 = path.join(fortKtxRawDir, `${mat}_${role}_256.ktx2`);
        const basisu256 = path.join(fortKtxBasisuDir, `${mat}_${role}_256.ktx2`);
        if (!fs.existsSync(zst256) || !fs.existsSync(ktx256)) {
          const mipPayloads256 = [];
          for (let m = 5; m <= 11; m++) {
            mipPayloads256.push(
              readSingleMipDdsRawPayload(path.join(fortDdsDir, `rdo_${mat}_${role}_m${m}.dds`))
            );
          }
          const tail256Dds = buildMultiMipDds(256, 256, dxgi, mipPayloads256);
          if (!fs.existsSync(zst256)) {
            fs.writeFileSync(
              zst256,
              zlib.zstdCompressSync(tail256Dds, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 } })
            );
          }
          if (!fs.existsSync(ktx256)) {
            fs.writeFileSync(ktx256, buildRawKtx2Zstd(256, 256, vkFormat, mipPayloads256));
          }
        }
        if (!fs.existsSync(basisu256)) {
          const srcPng = path.join(FORT8K_ENCODED_DIR, 'tmp_png', `${mat}_${role}`, 'mip5.png');
          if (fs.existsSync(srcPng)) {
            const isNormal = role === 'nor';
            const args = [
              '-ktx2',
              '-uastc',
              '-uastc_level',
              '1',
              '-mipmap',
              ...(srgb ? [] : ['-linear']),
              ...(isNormal ? ['-normal_map', '-separate_rg_to_color_alpha'] : []),
              '-output_file',
              basisu256,
              srcPng,
            ];
            execFileSync(BASISU_EXE, args, { stdio: 'ignore' });
          }
        }
      }
    }
  }

  const normalRgMarker = path.join(ktx2BasisuOut, '.normal_rg_v2');
  const needBasis =
    !fs.existsSync(normalRgMarker) ||
    MATERIALS.some((mat) =>
      ROLES.some(
        ({ role }) =>
          !fs.existsSync(path.join(ktx2BasisuOut, `${mat}_${role}.ktx2`)) ||
          !fs.existsSync(path.join(ktx2Basisu256Out, `${mat}_${role}.ktx2`))
      )
    );
  const needJpeg = MATERIALS.some((mat) => !fs.existsSync(path.join(jpegOut, `${mat}_m0.jpg`)));
  if (needBasis || needJpeg) {
    const pyScript = `
import os
from PIL import Image
mips_root = r"${path.join(FACTORY_RESULTS_DIR, 'mips')}"
tmp_png = r"${tmpPng}"
tmp_png_256 = r"${tmpPng256}"
jpeg_out = r"${jpegOut}"
mats = ${JSON.stringify(MATERIALS)}
for m in mats:
    for role in ["diff", "arm", "nor"]:
        src = os.path.join(mips_root, f"{m}_{role}", "mip3.webp")
        dst_png = os.path.join(tmp_png, f"{m}_{role}.png")
        if not os.path.exists(dst_png):
            Image.open(src).convert("RGBA").save(dst_png)
        src256 = os.path.join(mips_root, f"{m}_{role}", "mip4.webp")
        dst_png256 = os.path.join(tmp_png_256, f"{m}_{role}.png")
        if not os.path.exists(dst_png256):
            Image.open(src256).convert("RGBA").save(dst_png256)
    src1k = os.path.join(mips_root, f"{m}_diff", "mip2.webp")
    im = Image.open(src1k).convert("RGB")
    for lvl, dim in enumerate([1024, 512, 256, 128, 64]):
        dst_jpg = os.path.join(jpeg_out, f"{m}_m{lvl}.jpg")
        if not os.path.exists(dst_jpg):
            cur = im if im.size == (dim, dim) else im.resize((dim, dim), Image.Resampling.LANCZOS)
            cur.save(dst_jpg, "JPEG", quality=88, subsampling=2, progressive=False)
print("prepared png/jpeg assets")
`;
    execFileSync('python', ['-c', pyScript], { stdio: 'inherit' });
  }

  if (needBasis) {
    for (const mat of MATERIALS) {
      for (const { role, srgb } of ROLES) {
        const dst = path.join(ktx2BasisuOut, `${mat}_${role}.ktx2`);
        const isNormal = role === 'nor';
        if (isNormal || !fs.existsSync(dst)) {
          const srcPng = path.join(tmpPng, `${mat}_${role}.png`);
          const args = [
            '-ktx2',
            '-uastc',
            '-uastc_level',
            '1',
            '-mipmap',
            ...(srgb ? [] : ['-linear']),
            ...(isNormal ? ['-normal_map', '-separate_rg_to_color_alpha'] : []),
            '-output_file',
            dst,
            srcPng,
          ];
          execFileSync(BASISU_EXE, args, { stdio: 'ignore' });
        }
        const dst256 = path.join(ktx2Basisu256Out, `${mat}_${role}.ktx2`);
        if (!fs.existsSync(dst256)) {
          const srcPng256 = path.join(tmpPng256, `${mat}_${role}.png`);
          const args256 = [
            '-ktx2',
            '-uastc',
            '-uastc_level',
            '1',
            '-mipmap',
            ...(srgb ? [] : ['-linear']),
            ...(isNormal ? ['-normal_map', '-separate_rg_to_color_alpha'] : []),
            '-output_file',
            dst256,
            srcPng256,
          ];
          execFileSync(BASISU_EXE, args256, { stdio: 'ignore' });
        }
      }
    }
    fs.writeFileSync(normalRgMarker, 'v2-normal-rg-separate-alpha\n');
  }
}

// --- On-the-fly 4K & 8K 136x136 wrapped-border SVT tile slicers ---

const ddsRawCache = new Map();
function loadDdsPayloadCached(asset, mat, role, mip) {
  const key = `${asset}_${mat}_${role}_m${mip}`;
  let buf = ddsRawCache.get(key);
  if (!buf) {
    const ddsDir =
      asset === 'fort8k' ? path.join(FORT8K_ENCODED_DIR, 'dds') : path.join(FACTORY_RESULTS_DIR, 'dds');
    const filePath = path.join(ddsDir, `rdo_${mat}_${role}_m${mip}.dds`);
    if (!fs.existsSync(filePath)) return null;
    buf = readSingleMipDdsRawPayload(filePath);
    ddsRawCache.set(key, buf);
  }
  return buf;
}

// Slice 34x34 BC7/BC5 4x4 blocks (136x136 with wrapped 1-block=4px border) in <0.15ms!
function sliceWrappedBc136(asset, mat, role, mip, tx, ty) {
  const src = loadDdsPayloadCached(asset, mat, role, mip);
  if (!src) return null;
  const baseDim = asset === 'fort8k' ? 8192 : 4096;
  const fullDim = baseDim >> mip;
  if (fullDim < 128) return null;
  const blocksW = fullDim >> 2;
  const out = Buffer.alloc(34 * 34 * 16);
  const bx0 = tx * 32 - 1;
  const by0 = ty * 32 - 1;
  for (let y = 0; y < 34; y++) {
    const sy = ((by0 + y) % blocksW + blocksW) % blocksW;
    for (let x = 0; x < 34; x++) {
      const sx = ((bx0 + x) % blocksW + blocksW) % blocksW;
      const srcOff = (sy * blocksW + sx) * 16;
      const dstOff = (y * 34 + x) * 16;
      src.copy(out, dstOff, srcOff, srcOff + 16);
    }
  }
  return out;
}

const svtEncodedTileCache = new Map();
function getSvtHardwareTile(asset, kind, mat, role, mip, tx, ty) {
  const key = `${asset}:${kind}:${mat}:${role}:${mip}:${tx}:${ty}`;
  let cached = svtEncodedTileCache.get(key);
  if (cached) return cached;
  const roleInfo = ROLES.find((r) => r.role === role);
  if (!roleInfo) return null;
  const raw136 = sliceWrappedBc136(asset, mat, role, mip, tx, ty);
  if (!raw136) return null;

  if (kind === 'dds') {
    cached = buildMultiMipDds(136, 136, roleInfo.dxgi, [raw136]);
  } else if (kind === 'dds_zstd') {
    const dds = buildMultiMipDds(136, 136, roleInfo.dxgi, [raw136]);
    cached = zlib.zstdCompressSync(dds, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 4 } });
  } else if (kind === 'ktx2_raw') {
    cached = buildRawKtx2Zstd(136, 136, roleInfo.vkFormat, [raw136]);
  } else {
    return null;
  }
  if (svtEncodedTileCache.size > 4096) svtEncodedTileCache.clear();
  svtEncodedTileCache.set(key, cached);
  return cached;
}

// Persistent lazy Python Pillow worker for 136x136 wrapped WebP packets AND PNG slices for BasisU KTX2 tiles!
const TILE_SLICER_PY = `
import sys, os, io, json, struct
from PIL import Image
Image.MAX_IMAGE_PIXELS = None

img_cache = {}
def load_img(path):
    im = img_cache.get(path)
    if im is None:
        if not os.path.exists(path):
            return None
        im = Image.open(path).convert('RGB')
        img_cache[path] = im
    return im

def slice_wrapped_136_img(im, tx, ty):
    w, h = im.size
    x0 = tx * 128 - 4
    y0 = ty * 128 - 4
    if x0 >= 0 and y0 >= 0 and x0 + 136 <= w and y0 + 136 <= h:
        return im.crop((x0, y0, x0 + 136, y0 + 136))
    tile = Image.new('RGB', (136, 136))
    for oy in (-h, 0, h):
        sy0 = max(0, y0 + oy)
        sy1 = min(h, y0 + 136 + oy)
        if sy1 <= sy0:
            continue
        for ox in (-w, 0, w):
            sx0 = max(0, x0 + ox)
            sx1 = min(w, x0 + 136 + ox)
            if sx1 <= sx0:
                continue
            patch = im.crop((sx0, sy0, sx1, sy1))
            tile.paste(patch, (sx0 - x0 - ox, sy0 - y0 - oy))
    return tile

out = sys.stdout.buffer
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    mode = req['mode']
    wdir, mat, mip, tx, ty = req['webpDir'], req['mat'], int(req['mip']), int(req['tx']), int(req['ty'])
    if mode == 'webp_pkt':
        im_d = load_img(os.path.join(wdir, f'{mat}_diff', f'mip{mip}.webp'))
        im_a = load_img(os.path.join(wdir, f'{mat}_arm', f'mip{mip}.webp'))
        im_n = load_img(os.path.join(wdir, f'{mat}_nor', f'mip{mip}.webp'))
        if im_d is None or im_a is None or im_n is None:
            out.write(struct.pack('<I', 0))
            out.flush()
            continue
        def to_webp(im):
            b = io.BytesIO()
            slice_wrapped_136_img(im, tx, ty).save(b, format='WEBP', quality=86, method=1)
            return b.getvalue()
        bd, ba, bn = to_webp(im_d), to_webp(im_a), to_webp(im_n)
        pkt = struct.pack('<III', len(bd), len(ba), len(bn)) + bd + ba + bn
        out.write(struct.pack('<I', len(pkt)))
        out.write(pkt)
        out.flush()
    elif mode == 'png_single':
        role = req['role']
        im = load_img(os.path.join(wdir, f'{mat}_{role}', f'mip{mip}.webp'))
        if im is None:
            out.write(struct.pack('<I', 0))
            out.flush()
            continue
        dst_path = req['dstPng']
        slice_wrapped_136_img(im, tx, ty).convert('RGBA').save(dst_path)
        payload = b'OK'
        out.write(struct.pack('<I', len(payload)))
        out.write(payload)
        out.flush()
`;

let pyProc = null;
let pyRx = Buffer.alloc(0);
const pyQueue = [];

function ensurePyWorker() {
  if (pyProc && !pyProc.killed) return pyProc;
  pyProc = spawn('python', ['-u', '-c', TILE_SLICER_PY], { stdio: ['pipe', 'pipe', 'pipe'] });
  pyProc.stdout.on('data', (chunk) => {
    pyRx = Buffer.concat([pyRx, chunk]);
    while (pyRx.length >= 4 && pyQueue.length > 0) {
      const len = pyRx.readUInt32LE(0);
      if (pyRx.length < 4 + len) break;
      const body = pyRx.subarray(4, 4 + len);
      pyRx = pyRx.subarray(4 + len);
      const job = pyQueue.shift();
      job.resolve(len > 0 ? Buffer.from(body) : null);
    }
  });
  pyProc.on('exit', () => {
    while (pyQueue.length > 0) pyQueue.shift().resolve(null);
  });
  return pyProc;
}

function callPyWorker(req) {
  return new Promise((resolve) => {
    const proc = ensurePyWorker();
    pyQueue.push({ resolve });
    proc.stdin.write(JSON.stringify(req) + '\n');
  });
}

const svtWebpCache = new Map();
async function getSvtWebpPacket(asset, mat, mip, tx, ty) {
  const key = `${asset}:${mat}:${mip}:${tx}:${ty}`;
  if (svtWebpCache.has(key)) return svtWebpCache.get(key);
  const webpDir =
    asset === 'fort8k' ? path.join(FORT8K_ENCODED_DIR, 'mips') : path.join(FACTORY_RESULTS_DIR, 'mips');
  const pkt = await callPyWorker({
    mode: 'webp_pkt',
    webpDir,
    mat,
    mip,
    tx,
    ty,
  });
  if (pkt) {
    if (svtWebpCache.size > 4096) svtWebpCache.clear();
    svtWebpCache.set(key, pkt);
  }
  return pkt;
}

const svtBasisuCacheDir = path.join(DERIVED_DIR, 'svt_basisu_tiles');
const svtBasisuInFlight = new Map();
async function getSvtBasisuTile(asset, mat, role, mip, tx, ty) {
  const key = `${asset}_${mat}_${role}_m${mip}_${tx}_${ty}`;
  const dstKtx = path.join(svtBasisuCacheDir, `${key}.ktx2`);
  if (fs.existsSync(dstKtx)) {
    return fs.readFileSync(dstKtx);
  }
  if (svtBasisuInFlight.has(key)) {
    return svtBasisuInFlight.get(key);
  }
  const webpDir =
    asset === 'fort8k' ? path.join(FORT8K_ENCODED_DIR, 'mips') : path.join(FACTORY_RESULTS_DIR, 'mips');
  const p = (async () => {
    const tmpPng = path.join(svtBasisuCacheDir, `${key}.png`);
    const ok = await callPyWorker({
      mode: 'png_single',
      webpDir,
      mat,
      role,
      mip,
      tx,
      ty,
      dstPng: tmpPng,
    });
    if (!ok) return null;
    const isSrgb = role === 'diff';
    const isNormal = role === 'nor';
    const args = [
      '-ktx2',
      '-uastc',
      '-uastc_level',
      '0',
      ...(isSrgb ? [] : ['-linear']),
      ...(isNormal ? ['-normal_map', '-separate_rg_to_color_alpha'] : []),
      '-output_file',
      dstKtx,
      tmpPng,
    ];
    execFileSync(BASISU_EXE, args, { stdio: 'ignore' });
    return fs.readFileSync(dstKtx);
  })().finally(() => {
    svtBasisuInFlight.delete(key);
  });
  svtBasisuInFlight.set(key, p);
  return p;
}

function createServer() {
  return http.createServer(async (req, res) => {
    const cleanUrl = (req.url ?? '/').split('?')[0];
    if (cleanUrl === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    // Dynamic SVT 4K (/svt/...) & 8K (/svt8k/...) 136px tile routes
    const hwMatch = cleanUrl.match(
      /^\/(svt8k|svt)\/(dds|dds_zstd|ktx2_raw)\/([a-z0-9_]+)_(diff|arm|nor)_m(\d+)_(\d+)_(\d+)\.(dds|dds\.zst|ktx2)$/
    );
    if (hwMatch) {
      const [, prefix, kind, mat, role, mipStr, txStr, tyStr] = hwMatch;
      const asset = prefix === 'svt8k' ? 'fort8k' : 'factory';
      const buf = getSvtHardwareTile(asset, kind, mat, role, Number(mipStr), Number(txStr), Number(tyStr));
      if (!buf) {
        res.writeHead(404);
        res.end('SVT tile not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(buf);
      return;
    }

    const basisMatch = cleanUrl.match(
      /^\/(svt8k|svt)\/ktx2_basisu\/([a-z0-9_]+)_(diff|arm|nor)_m(\d+)_(\d+)_(\d+)\.ktx2$/
    );
    if (basisMatch) {
      const [, prefix, mat, role, mipStr, txStr, tyStr] = basisMatch;
      const asset = prefix === 'svt8k' ? 'fort8k' : 'factory';
      const buf = await getSvtBasisuTile(asset, mat, role, Number(mipStr), Number(txStr), Number(tyStr));
      if (!buf) {
        res.writeHead(404);
        res.end('SVT BasisU tile not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(buf);
      return;
    }

    const webpMatch = cleanUrl.match(/^\/(svt8k|svt)\/webp\/([a-z0-9_]+)_m(\d+)_(\d+)_(\d+)\.wbin$/);
    if (webpMatch) {
      const [, prefix, mat, mipStr, txStr, tyStr] = webpMatch;
      const asset = prefix === 'svt8k' ? 'fort8k' : 'factory';
      const buf = await getSvtWebpPacket(asset, mat, Number(mipStr), Number(txStr), Number(tyStr));
      if (!buf) {
        res.writeHead(404);
        res.end('SVT WebP tile not found');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(buf);
      return;
    }

    let filePath;
    if (cleanUrl === '/' || cleanUrl === '/index.html') {
      filePath = path.join(EXAMPLE_DIR, 'index.html');
    } else if (cleanUrl.startsWith('/assets/fort8k/encoded/')) {
      filePath = path.join(FORT8K_ENCODED_DIR, cleanUrl.slice('/assets/fort8k/encoded/'.length));
    } else if (cleanUrl.startsWith('/assets/fort8k/textures/')) {
      filePath = path.join(FORT8K_DIR, 'raw', 'textures', cleanUrl.slice('/assets/fort8k/textures/'.length));
    } else if (cleanUrl.startsWith('/assets/fort8k/')) {
      filePath = path.join(FORT8K_DIR, cleanUrl.slice('/assets/fort8k/'.length));
    } else if (cleanUrl.startsWith('/assets/factory/mips/')) {
      filePath = path.join(FACTORY_RESULTS_DIR, 'mips', cleanUrl.slice('/assets/factory/mips/'.length));
    } else if (cleanUrl.startsWith('/assets/factory/ntc/')) {
      filePath = path.join(FACTORY_RESULTS_DIR, 'ntc', cleanUrl.slice('/assets/factory/ntc/'.length));
    } else if (cleanUrl.startsWith('/assets/factory/')) {
      filePath = path.join(FACTORY_MODEL_DIR, cleanUrl.slice('/assets/factory/'.length));
    } else if (cleanUrl.startsWith('/assets/gltf_codecs/')) {
      filePath = path.join(DERIVED_DIR, cleanUrl.slice('/assets/gltf_codecs/'.length));
    } else if (fs.existsSync(path.join(EXAMPLE_DIR, cleanUrl.slice(1)))) {
      filePath = path.join(EXAMPLE_DIR, cleanUrl.slice(1));
    } else {
      filePath = path.join(DIST_DIR, cleanUrl.slice(1));
    }

    if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      console.warn(`[404] ${cleanUrl}`);
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(filePath).pipe(res);
  });
}

prepareDerivedAssets();
const serveOnly = process.argv.includes('--serve');
const port = Number(process.env.PORT ?? 8898);
const server = createServer();

await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${port}/`;
console.log(`glTF 5-codec + SVT test server ready at ${baseUrl}`);

if (!serveOnly) {
  const browser = await chromium.launch({
    executablePath: CHROME_PATH,
    headless: false,
    args: ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--window-size=1280,800'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(`PAGEERROR: ${e.message}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      errors.push(`CONSOLE_ERROR: ${msg.text()}`);
    }
  });

  const wholeModes = [
    { mode: 'image', expectAlbedo: 'rgba8unorm-srgb' },
    { mode: 'dds', expectAlbedo: 'bc7-rgba-unorm-srgb' },
    { mode: 'dds-zstd', expectAlbedo: 'bc7-rgba-unorm-srgb' },
    { mode: 'ktx2-raw', expectAlbedo: 'bc7-rgba-unorm-srgb' },
    { mode: 'ktx2-basisu', expectAlbedo: 'bc7-rgba-unorm-srgb' },
    { mode: 'ktx2-basisu-bc1', expectAlbedo: 'bc1-rgba-unorm-srgb' },
    { mode: 'ntc-sample', expectAlbedo: 'ntc-int8-mlp' },
    { mode: 'jpeg-block', expectAlbedo: 'jpeg-mcu-cache' },
  ];

  const svtModes = [
    { mode: 'dds-zstd', expectPool: 'bc7-bc5', shot: 'gltf_svt_dds_zstd.png' },
    { mode: 'ktx2-raw', expectPool: 'bc7-bc5' },
    { mode: 'ktx2-basisu', expectPool: 'bc7-bc5', shot: 'gltf_svt_ktx2_basisu.png' },
    { mode: 'image', expectPool: 'rgba8', shot: 'gltf_svt_webp.png' },
    { mode: 'jpeg-block', expectProgressive: true, shot: 'gltf_svt_jpeg_stream.png' },
  ];

  const testFort8k = process.argv.includes('--fort8k');
  const results = { asset: testFort8k ? 'fort8k' : 'factory', whole: [], svt: [] };
  try {
    await page.goto(`${baseUrl}?asset=${testFort8k ? 'fort8k' : 'factory'}&noAutoLoad=1`, {
      waitUntil: 'domcontentloaded',
    });
    await page.waitForFunction(() => Boolean(window.__gltfCodecHarness), { timeout: 20000 });

    const checkMat = (diag) =>
      testFort8k
        ? diag.materials.find((x) => x.name.includes('wall_1'))
        : diag.materials.find((x) => x.name.includes('brick') && !x.name.includes('doors'));

    // 1. Verify whole-mip ordinary glTF modes
    const activeWholeModes = testFort8k
      ? [
          { mode: 'dds-zstd', expectAlbedo: 'bc7-rgba-unorm-srgb' },
          { mode: 'ktx2-raw', expectAlbedo: 'bc7-rgba-unorm-srgb' },
          { mode: 'ktx2-basisu', expectAlbedo: 'bc7-rgba-unorm-srgb' },
          { mode: 'ntc-sample', expectAlbedo: 'ntc-int8-mlp' },
          { mode: 'jpeg-block', expectAlbedo: 'jpeg-mcu-cache' },
        ]
      : wholeModes;

    for (const item of activeWholeModes) {
      const info = await page.evaluate(async (m) => {
        const res = await window.__gltfCodecHarness.loadMode(m, false);
        for (let i = 0; i < 12; i++) await new Promise((r) => requestAnimationFrame(r));
        const diag = await window.__gltfCodecHarness.refreshDiagnostics(res.elapsedMs);
        return { elapsedMs: res.elapsedMs, diag };
      }, item.mode);

      const sampleMat = checkMat(info.diag);
      if (!sampleMat || sampleMat.albedoFormat !== item.expectAlbedo) {
        throw new Error(
          `Whole mode ${item.mode}: expected ${item.expectAlbedo}, got ${sampleMat?.albedoFormat}`
        );
      }
      results.whole.push({
        mode: item.mode,
        elapsedMs: info.elapsedMs,
        width: sampleMat.width,
        albedoFormat: sampleMat.albedoFormat,
        totalGpuMiB: Number((info.diag.totalGpuBytes / 1048576).toFixed(1)),
      });
    }

    // 2. Verify SVT virtual-texture ordinary glTF modes!
    if (testFort8k) {
      // Hero overview shot first with SVT 8K BC7+BC5
      await page.evaluate(() => window.__gltfCodecHarness.setPose('hero'));
      await page.evaluate(async () => {
        const res = await window.__gltfCodecHarness.loadMode('dds-zstd', true);
        const start = performance.now();
        while (performance.now() - start < 3500) {
          for (let i = 0; i < 10; i++) await new Promise((r) => requestAnimationFrame(r));
          const d = await window.__gltfCodecHarness.refreshDiagnostics(res.elapsedMs);
          if (d?.svt && d.svt.poolSlotsUsed >= 20) break;
        }
      });
      await page.screenshot({ path: path.join(ARTIFACT_DIR, 'fort8k_gltf_hero.png') });
    }

    await page.evaluate((poseId) => window.__gltfCodecHarness.setPose(poseId), testFort8k ? 'plaster8k' : 'close');
    const activeSvtModes = testFort8k
      ? [
          { mode: 'dds-zstd', expectPool: 'bc7-bc5', shot: 'fort8k_gltf_svt_dds_zstd.png' },
          { mode: 'ktx2-raw', expectPool: 'bc7-bc5' },
          { mode: 'ktx2-basisu', expectPool: 'bc7-bc5', shot: 'fort8k_gltf_svt_ktx2_basisu.png' },
          { mode: 'image', expectPool: 'rgba8', shot: 'fort8k_gltf_svt_webp.png' },
          { mode: 'jpeg-block', expectProgressive: true },
        ]
      : svtModes;

    for (const item of activeSvtModes) {
      const info = await page.evaluate(
        async ({ m, isFort }) => {
          const res = await window.__gltfCodecHarness.loadMode(m, true);
          const start = performance.now();
          let diag = res.diag;
          while (performance.now() - start < 6500) {
            for (let i = 0; i < 10; i++) await new Promise((r) => requestAnimationFrame(r));
            diag = await window.__gltfCodecHarness.refreshDiagnostics(res.elapsedMs);
            if (m === 'jpeg-block') {
              const b = diag?.materials?.find((x) =>
                isFort ? x.name.includes('wall_1') : x.name.includes('brick') && !x.name.includes('doors')
              );
              if (b && b.width >= 1024 && b.mipCount >= 5) {
                for (let i = 0; i < 15; i++) await new Promise((r) => requestAnimationFrame(r));
                diag = await window.__gltfCodecHarness.refreshDiagnostics(res.elapsedMs);
                break;
              }
            } else if (
              diag?.svt &&
              diag.svt.poolSlotsUsed >= 24 &&
              (isFort ? diag.svt.tiles8k >= 4 : diag.svt.tiles4k + diag.svt.tiles2k >= 8)
            ) {
              for (let i = 0; i < 20; i++) await new Promise((r) => requestAnimationFrame(r));
              diag = await window.__gltfCodecHarness.refreshDiagnostics(res.elapsedMs);
              break;
            }
          }
          return { elapsedMs: res.elapsedMs, diag };
        },
        { m: item.mode, isFort: testFort8k }
      );

      if (item.expectProgressive) {
        const sampleMat = checkMat(info.diag);
        if (!sampleMat || sampleMat.albedoFormat !== 'jpeg-mcu-stream' || sampleMat.width < 1024) {
          throw new Error(
            `SVT jpeg-block progressive failed: format=${sampleMat?.albedoFormat} width=${sampleMat?.width}`
          );
        }
        results.svt.push({
          mode: 'svt:jpeg-block',
          firstPaintMs: info.elapsedMs,
          finalWidth: sampleMat.width,
          finalMips: sampleMat.mipCount,
          totalGpuMiB: Number((info.diag.totalGpuBytes / 1048576).toFixed(1)),
        });
      } else {
        const s = info.diag.svt;
        if (!s || s.poolFormat !== item.expectPool || s.tileUploads <= 0 || s.poolSlotsUsed <= 0) {
          throw new Error(
            `SVT mode ${item.mode} failed: pool=${s?.poolFormat} uploads=${s?.tileUploads} used=${s?.poolSlotsUsed}`
          );
        }
        results.svt.push({
          mode: `svt:${item.mode}`,
          firstPaintMs: info.elapsedMs,
          virtualDimension: s.virtualDimension,
          tailDimension: s.tailDimension,
          poolFormat: s.poolFormat,
          poolSlotsUsed: s.poolSlotsUsed,
          poolSlotsAllocated: s.poolSlotsAllocated,
          tiles8k: s.tiles8k ?? 0,
          tiles4k: s.tiles4k,
          tiles2k: s.tiles2k,
          tiles1k: s.tiles1k,
          tiles512: s.tiles512,
          tileUploads: s.tileUploads,
          totalGpuMiB: Number((info.diag.totalGpuBytes / 1048576).toFixed(1)),
        });
      }

      if (item.shot) {
        await page.screenshot({ path: path.join(ARTIFACT_DIR, item.shot) });
      }
    }

    if (errors.length > 0) {
      throw new Error(`Browser errors detected:\n${errors.join('\n')}`);
    }
    console.log(JSON.stringify({ ok: true, results }, null, 2));
  } finally {
    await browser.close();
    server.close();
    if (pyProc && !pyProc.killed) pyProc.kill();
  }
}
