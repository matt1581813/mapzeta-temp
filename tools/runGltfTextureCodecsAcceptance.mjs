import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';

const PROJECT_ROOT = process.cwd();
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const EXAMPLE_DIR = path.join(PROJECT_ROOT, 'examples', 'gltfTextureCodecs');
const DERIVED_DIR = path.join(PROJECT_ROOT, '.tmp', '.build', 'gltf-codec-assets');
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
    comp: zlib.zstdCompressSync(raw, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 } }),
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
  const ktx2RawOut = path.join(DERIVED_DIR, 'ktx2_raw');
  const ktx2BasisuOut = path.join(DERIVED_DIR, 'ktx2_basisu');
  const jpegOut = path.join(DERIVED_DIR, 'jpeg_mips');
  const tmpPng = path.join(DERIVED_DIR, 'tmp_png');
  for (const d of [ddsOut, ddsZstdOut, ktx2RawOut, ktx2BasisuOut, jpegOut, tmpPng]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // 1. Multi-mip DDS (1024..4), DDS+Zstd supercompressed, and KTX2 Raw+Zstd from existing RDO BC7/BC5 DDS mips
  const ddsSrcDir = path.join(FACTORY_RESULTS_DIR, 'dds');
  for (const mat of MATERIALS) {
    for (const { role, dxgi, vkFormat } of ROLES) {
      const ddsFile = path.join(ddsOut, `${mat}_${role}.dds`);
      const zstFile = path.join(ddsZstdOut, `${mat}_${role}.dds.zst`);
      const ktxRawFile = path.join(ktx2RawOut, `${mat}_${role}.ktx2`);
      if (fs.existsSync(ddsFile) && fs.existsSync(zstFile) && fs.existsSync(ktxRawFile)) {
        continue;
      }
      const mipPayloads = [];
      for (let m = 2; m <= 10; m++) {
        mipPayloads.push(readSingleMipDdsRawPayload(path.join(ddsSrcDir, `rdo_${mat}_${role}_m${m}.dds`)));
      }
      const multiDds = buildMultiMipDds(1024, 1024, dxgi, mipPayloads);
      fs.writeFileSync(ddsFile, multiDds);
      const zstBytes = zlib.zstdCompressSync(multiDds, {
        params: { [zlib.constants.ZSTD_c_compressionLevel]: 6 },
      });
      fs.writeFileSync(zstFile, zstBytes);
      const ktxRawBytes = buildRawKtx2Zstd(1024, 1024, vkFormat, mipPayloads);
      fs.writeFileSync(ktxRawFile, ktxRawBytes);
    }
  }

  // 2. Convert 512px WebP -> PNG for fast BasisU UASTC+Zstd KTX2 encoding + baseline 4:2:0 JPEG mip chains
  const normalRgMarker = path.join(ktx2BasisuOut, '.normal_rg_v2');
  const needBasis =
    !fs.existsSync(normalRgMarker) ||
    MATERIALS.some((mat) =>
      ROLES.some(({ role }) => !fs.existsSync(path.join(ktx2BasisuOut, `${mat}_${role}.ktx2`)))
    );
  const needJpeg = MATERIALS.some(
    (mat) => !fs.existsSync(path.join(jpegOut, `${mat}_m0.jpg`))
  );
  if (needBasis || needJpeg) {
    const pyScript = `
import os
from PIL import Image
mips_root = r"${path.join(FACTORY_RESULTS_DIR, 'mips')}"
tmp_png = r"${tmpPng}"
jpeg_out = r"${jpegOut}"
mats = ${JSON.stringify(MATERIALS)}
for m in mats:
    for role in ["diff", "arm", "nor"]:
        src = os.path.join(mips_root, f"{m}_{role}", "mip3.webp")
        dst_png = os.path.join(tmp_png, f"{m}_{role}.png")
        if not os.path.exists(dst_png):
            Image.open(src).convert("RGBA").save(dst_png)
    # 5-level baseline 4:2:0 JPEG mip chain (1024 -> 512 -> 256 -> 128 -> 64) for jpeg_textures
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
        if (!isNormal && fs.existsSync(dst)) continue;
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
    }
    fs.writeFileSync(normalRgMarker, 'v2-normal-rg-separate-alpha\n');
  }
}

function createServer() {
  return http.createServer((req, res) => {
    const cleanUrl = (req.url ?? '/').split('?')[0];
    if (cleanUrl === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    let filePath;
    if (cleanUrl === '/' || cleanUrl === '/index.html') {
      filePath = path.join(EXAMPLE_DIR, 'index.html');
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
console.log(`glTF 5-codec test server ready at ${baseUrl}`);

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

  const modesToVerify = [
    { mode: 'image', expectAlbedo: 'rgba8unorm-srgb' },
    { mode: 'dds', expectAlbedo: 'bc7-rgba-unorm-srgb' },
    { mode: 'dds-zstd', expectAlbedo: 'bc7-rgba-unorm-srgb' },
    { mode: 'ktx2-raw', expectAlbedo: 'bc7-rgba-unorm-srgb' },
    { mode: 'ktx2-basisu', expectAlbedo: 'bc7-rgba-unorm-srgb' },
    { mode: 'ktx2-basisu-bc1', expectAlbedo: 'bc1-rgba-unorm-srgb' },
    { mode: 'ntc-decode', expectAlbedo: 'rgba8unorm-srgb' },
    { mode: 'ntc-sample', expectAlbedo: 'ntc-int8-mlp' },
    { mode: 'jpeg-block', expectAlbedo: 'jpeg-mcu-cache' },
  ];

  const results = [];
  try {
    await page.goto(`${baseUrl}?noAutoLoad=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(window.__gltfCodecHarness), { timeout: 20000 });

    for (const item of modesToVerify) {
      const info = await page.evaluate(async (m) => {
        const res = await window.__gltfCodecHarness.loadMode(m);
        // Let 20 frames render (especially important for jpeg_textures on-demand GPU block decoding & TAA settle!)
        for (let i = 0; i < 20; i++) {
          await new Promise((r) => requestAnimationFrame(r));
        }
        const diag = await window.__gltfCodecHarness.refreshDiagnostics(res.elapsedMs);
        return { elapsedMs: res.elapsedMs, diag };
      }, item.mode);

      const brick = info.diag.materials.find((x) => x.name.includes('brick') && !x.name.includes('doors'));
      if (!brick || brick.albedoFormat !== item.expectAlbedo) {
        throw new Error(
          `Mode ${item.mode}: expected albedoFormat=${item.expectAlbedo}, got ${brick?.albedoFormat}`
        );
      }

      const shotPath = path.join(ARTIFACT_DIR, `gltf_codec_${item.mode}.png`);
      if (
        item.mode === 'dds-zstd' ||
        item.mode === 'ktx2-basisu' ||
        item.mode === 'ntc-sample' ||
        item.mode === 'jpeg-block'
      ) {
        await page.screenshot({ path: shotPath });
      }

      results.push({
        mode: item.mode,
        elapsedMs: info.elapsedMs,
        albedoFormat: brick.albedoFormat,
        armFormat: brick.armFormat ?? null,
        normalFormat: brick.normalFormat ?? null,
        width: brick.width,
        mipCount: brick.mipCount,
        totalGpuMiB: Number((info.diag.totalGpuBytes / (1024 * 1024)).toFixed(1)),
        draws: info.diag.drawCount,
        triangles: info.diag.triangleCount,
      });
    }

    if (errors.length > 0) {
      throw new Error(`Browser errors detected:\n${errors.join('\n')}`);
    }
    console.log(JSON.stringify({ ok: true, modesVerified: results.length, results }, null, 2));
  } finally {
    await browser.close();
    server.close();
  }
}
