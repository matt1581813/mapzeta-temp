import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const PROJECT_ROOT = process.cwd();
const DIST_DIR = path.join(PROJECT_ROOT, 'dist');
const EXAMPLE_DIR = path.join(PROJECT_ROOT, 'examples', 'nanitePbr4k');
const BENCH_ROOT = 'D:/3rdParty/texture_codec_bench';

const FACTORY_MODEL_DIR = path.join(BENCH_ROOT, 'models', 'modular_factory_facade');
const FACTORY_RESULTS_DIR = path.join(BENCH_ROOT, 'results', 'factory_building_4k');
const CAMERA_MODEL_DIR = path.join(BENCH_ROOT, 'models', 'Camera_01');
const CAMERA_RESULTS_DIR = path.join(BENCH_ROOT, 'results', 'model4k_camera01');
const FORT8K_ROOT = path.join(PROJECT_ROOT, '.tmp', '.build', 'fort8k');
const FORT8K_ENCODED_DIR = path.join(FORT8K_ROOT, 'encoded');
const MZN_ROOT = path.join(PROJECT_ROOT, '.tmp', '.build', 'mzn');
const MZN_BIM_ROOT = path.join(PROJECT_ROOT, '.tmp', '.build', 'mzn_bim');
const CHINA_ZUN_SECTION_ORDER = ['bottom', '01', '02', '03', '04', '05', '06', '07', 'top'];

const ARTIFACT_DIR =
  process.env.MAPZETA_PBR_OUT_DIR ??
  'C:/Users/matt/.gemini/antigravity/brain/5a25b2ad-935e-4f53-a8e9-b21a1b5ba2f3';

const CHROME_PATH = 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.gltf': 'application/json; charset=utf-8',
  '.bin': 'application/octet-stream',
  '.dds': 'application/octet-stream',
  '.ntc': 'application/octet-stream',
  '.mzft': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

function buildPackedMips(ddsDir, webpBaseDir, urlPrefix, prefix, role, bcFormat, imgFormat) {
  const list = [];
  // Individual high-res mips: 4096 (m0), 2048 (m1), 1024 (m2), 512 (m3)
  for (let m = 0; m <= 3; m++) {
    const dim = 4096 >> m;
    const ddsFile = `rdo_${prefix}_${role}_m${m}.dds`;
    const ddsPath = path.join(ddsDir, ddsFile);
    if (fs.existsSync(ddsPath)) {
      list.push({
        mip: m,
        width: dim,
        height: dim,
        url: `${urlPrefix}/dds/${ddsFile}`,
        format: bcFormat,
        byteLength: fs.statSync(ddsPath).size,
      });
    }
    const webpPath = path.join(webpBaseDir, `${prefix}_${role}`, `mip${m}.webp`);
    if (fs.existsSync(webpPath)) {
      list.push({
        mip: m,
        width: dim,
        height: dim,
        url: `${urlPrefix}/mips/${prefix}_${role}/mip${m}.webp`,
        format: imgFormat,
        byteLength: fs.statSync(webpPath).size,
      });
    }
  }
  // Single packed multi-mip resident tail (256..4px = 7 mips in 1 file)
  const tailFile = `rdo_${prefix}_${role}_tail256.dds`;
  const tailPath = path.join(ddsDir, tailFile);
  if (fs.existsSync(tailPath)) {
    list.push({
      mip: 4,
      width: 256,
      height: 256,
      url: `${urlPrefix}/dds/${tailFile}`,
      format: bcFormat,
      byteLength: fs.statSync(tailPath).size,
    });
  } else {
    for (let m = 4; m <= 10; m++) {
      const dim = Math.max(4, 4096 >> m);
      const ddsFile = `rdo_${prefix}_${role}_m${m}.dds`;
      const ddsPath = path.join(ddsDir, ddsFile);
      if (fs.existsSync(ddsPath)) {
        list.push({
          mip: m,
          width: dim,
          height: dim,
          url: `${urlPrefix}/dds/${ddsFile}`,
          format: bcFormat,
          byteLength: fs.statSync(ddsPath).size,
        });
      }
    }
  }
  const webpTailPath = path.join(webpBaseDir, `${prefix}_${role}`, 'mip4.webp');
  if (fs.existsSync(webpTailPath)) {
    list.push({
      mip: 4,
      width: 256,
      height: 256,
      url: `${urlPrefix}/mips/${prefix}_${role}/mip4.webp`,
      format: imgFormat,
      byteLength: fs.statSync(webpTailPath).size,
    });
  }
  return list;
}

function readDdsMip0Blocks(ddsPath) {
  const buf = fs.readFileSync(ddsPath);
  const fourCC = buf.subarray(84, 88).toString('ascii');
  const offset = fourCC === 'DX10' ? 148 : 128;
  const w0 = buf.readUInt32LE(16);
  const h0 = buf.readUInt32LE(12);
  const len = (w0 >> 2) * (h0 >> 2) * 16;
  return { raw: buf.subarray(offset, offset + len), dim: w0 };
}

const SVT_DDS_CACHE_MAX = 24;
const svtDdsCache = new Map();
function getCachedSvtMip(ddsDir, prefix, role, mip) {
  const key = `${ddsDir}|${prefix}|${role}|${mip}`;
  let entry = svtDdsCache.get(key);
  if (entry !== undefined) {
    // Refresh LRU order
    svtDdsCache.delete(key);
    svtDdsCache.set(key, entry);
    return entry;
  }
  const filePath = path.join(ddsDir, `rdo_${prefix}_${role}_m${mip}.dds`);
  if (!fs.existsSync(filePath)) return undefined;
  entry = readDdsMip0Blocks(filePath);
  if (svtDdsCache.size >= SVT_DDS_CACHE_MAX) {
    const oldestKey = svtDdsCache.keys().next().value;
    if (oldestKey !== undefined) svtDdsCache.delete(oldestKey);
  }
  svtDdsCache.set(key, entry);
  return entry;
}

// Slice a 128x128 logic tile + 4px seamless wrapped neighbor border (= 136x136 = 34x34 BC blocks = 18,496 B).
function sliceBcTile136(rawMipBuf, mipDim, tx, ty) {
  const blocksPerRow = mipDim >> 2;
  const baseBx = tx * 32;
  const baseBy = ty * 32;
  const out = Buffer.allocUnsafe(34 * 34 * 16);
  const mask = blocksPerRow - 1;
  for (let by = -1; by <= 32; by++) {
    const srcBy = (baseBy + by) & mask;
    const dstRowOff = (by + 1) * 34 * 16;
    const srcRowOff = srcBy * blocksPerRow * 16;
    const leftBx = (baseBx - 1) & mask;
    rawMipBuf.copy(out, dstRowOff, srcRowOff + leftBx * 16, srcRowOff + (leftBx + 1) * 16);
    rawMipBuf.copy(out, dstRowOff + 16, srcRowOff + baseBx * 16, srcRowOff + (baseBx + 32) * 16);
    const rightBx = (baseBx + 32) & mask;
    rawMipBuf.copy(out, dstRowOff + 33 * 16, srcRowOff + rightBx * 16, srcRowOff + (rightBx + 1) * 16);
  }
  return out;
}

function buildSvtTilePacket(ddsDir, prefix, mip, tx, ty) {
  const diff = getCachedSvtMip(ddsDir, prefix, 'diff', mip);
  const arm = getCachedSvtMip(ddsDir, prefix, 'arm', mip);
  const nor = getCachedSvtMip(ddsDir, prefix, 'nor', mip);
  if (!diff || !arm || !nor) return undefined;
  const tDiff = sliceBcTile136(diff.raw, diff.dim, tx, ty);
  const tArm = sliceBcTile136(arm.raw, arm.dim, tx, ty);
  const tNor = sliceBcTile136(nor.raw, nor.dim, tx, ty);
  return Buffer.concat([tDiff, tArm, tNor]);
}

const SVT_NTC_CACHE_MAX = 8;
const svtNtcCache = new Map();
function getCachedNtcContainer(ntcDir, prefix) {
  const key = `${ntcDir}|${prefix}`;
  let entry = svtNtcCache.get(key);
  if (entry !== undefined) {
    svtNtcCache.delete(key);
    svtNtcCache.set(key, entry);
    return entry;
  }
  const filePath = path.join(ntcDir, `${prefix}.ntc`);
  if (!fs.existsSync(filePath)) return undefined;
  const buf = fs.readFileSync(filePath);
  if (buf.byteLength < 40 || buf.readUInt32LE(0) !== 0x5845544e) return undefined;
  const jsonOffset = Number(buf.readBigUInt64LE(8));
  const jsonSize = Number(buf.readBigUInt64LE(16));
  const binaryOffset = Number(buf.readBigUInt64LE(24));
  let jsonEnd = jsonOffset + jsonSize;
  while (jsonEnd > jsonOffset && buf[jsonEnd - 1] === 0) jsonEnd--;
  const doc = JSON.parse(buf.subarray(jsonOffset, jsonEnd).toString('utf8'));
  entry = { buf, doc, binaryOffset };
  if (svtNtcCache.size >= SVT_NTC_CACHE_MAX) {
    const oldestKey = svtNtcCache.keys().next().value;
    if (oldestKey !== undefined) svtNtcCache.delete(oldestKey);
  }
  svtNtcCache.set(key, entry);
  return entry;
}

function sliceWrappedLatentPatch(buf, viewStart, wL, hL, ox, oy, pw, ph) {
  const out = Buffer.allocUnsafe(pw * ph * 2);
  const srcStride = wL * 2;
  const dstStride = pw * 2;
  for (let dy = 0; dy < ph; dy++) {
    const sy = (((oy + dy) % hL) + hL) % hL;
    const srcRow = viewStart + sy * srcStride;
    const dstRow = dy * dstStride;
    let remaining = pw;
    let curX = ((ox % wL) + wL) % wL;
    let dstOff = dstRow;
    while (remaining > 0) {
      const span = Math.min(remaining, wL - curX);
      const byteLen = span * 2;
      buf.copy(out, dstOff, srcRow + curX * 2, srcRow + curX * 2 + byteLen);
      dstOff += byteLen;
      remaining -= span;
      curX = 0;
    }
  }
  return out;
}

function computeLatentPatchBounds(wC, hC, wL, hL, tx, ty) {
  const scaleX = wL / wC;
  const scaleY = hL / hC;
  const ox = Math.floor((tx * 128 - 3.5) * scaleX - 0.5);
  const ex = Math.floor((tx * 128 + 131.5) * scaleX - 0.5) + 1;
  const oy = Math.floor((ty * 128 - 3.5) * scaleY - 0.5);
  const ey = Math.floor((ty * 128 + 131.5) * scaleY - 0.5) + 1;
  return {
    ox,
    oy,
    pw: Math.min(wL, ex - ox + 1),
    ph: Math.min(hL, ey - oy + 1),
  };
}

// Slice ONLY the wrapped BGRA4 latent patch from latentMip[0] + latentMip[1] needed for one 136x136 SVT tile (~9.5 KB at 4K!).
function buildSvtNtcTilePacket(ntcDir, prefix, mip, tx, ty) {
  const container = getCachedNtcContainer(ntcDir, prefix);
  if (!container) return undefined;
  const { buf, doc, binaryOffset } = container;
  const cm = doc.colorMips?.[mip];
  if (!cm) return undefined;
  const lmIdx0 = cm.latentMip;
  const lm0 = doc.latents?.[lmIdx0];
  const lm1 = doc.latents?.[lmIdx0 + 1];
  if (!lm0 || !lm1) return undefined;
  const wC = cm.width ?? Math.max(doc.width >> mip, 1);
  const hC = cm.height ?? Math.max(doc.height >> mip, 1);
  const numLayers = lm0.layerViews.length;
  const b0 = computeLatentPatchBounds(wC, hC, lm0.width, lm0.height, tx, ty);
  const b1 = computeLatentPatchBounds(wC, hC, lm1.width, lm1.height, tx, ty);

  const header = Buffer.alloc(32);
  header.writeUInt32LE(0x5043544e, 0); // 'NTCP'
  header.writeUInt16LE(numLayers, 4);
  header.writeUInt16LE(lmIdx0, 6);
  header.writeInt32LE(b0.ox, 8);
  header.writeInt32LE(b0.oy, 12);
  header.writeUInt16LE(b0.pw, 16);
  header.writeUInt16LE(b0.ph, 18);
  header.writeInt32LE(b1.ox, 20);
  header.writeInt32LE(b1.oy, 24);
  header.writeUInt16LE(b1.pw, 28);
  header.writeUInt16LE(b1.ph, 30);

  const parts = [header];
  for (let l = 0; l < numLayers; l++) {
    const view = doc.views[lm0.layerViews[l]];
    parts.push(
      sliceWrappedLatentPatch(
        buf,
        binaryOffset + view.offset,
        lm0.width,
        lm0.height,
        b0.ox,
        b0.oy,
        b0.pw,
        b0.ph
      )
    );
  }
  for (let l = 0; l < numLayers; l++) {
    const view = doc.views[lm1.layerViews[l]];
    parts.push(
      sliceWrappedLatentPatch(
        buf,
        binaryOffset + view.offset,
        lm1.width,
        lm1.height,
        b1.ox,
        b1.oy,
        b1.pw,
        b1.ph
      )
    );
  }
  return Buffer.concat(parts);
}

// Persistent lazy Python Pillow worker for on-the-fly 136x136 wrapped WebP SVT tile slicing (4px neighbor border).
const WEBP_SLICER_PY = `
import sys, os, io, json, struct
from collections import OrderedDict
from PIL import Image
Image.MAX_IMAGE_PIXELS = None

IMG_CACHE_MAX = 24
img_cache = OrderedDict()
def load_img(path):
    im = img_cache.get(path)
    if im is not None:
        img_cache.move_to_end(path)
        return im
    if not os.path.exists(path):
        return None
    im = Image.open(path).convert('RGB')
    while len(img_cache) >= IMG_CACHE_MAX:
        _, evicted = img_cache.popitem(last=False)
        try:
            evicted.close()
        except Exception:
            pass
    img_cache[path] = im
    return im

def slice_wrapped_136(im, tx, ty):
    w, h = im.size
    x0 = tx * 128 - 4
    y0 = ty * 128 - 4
    if x0 >= 0 and y0 >= 0 and x0 + 136 <= w and y0 + 136 <= h:
        tile = im.crop((x0, y0, x0 + 136, y0 + 136))
    else:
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
    buf = io.BytesIO()
    tile.save(buf, format='WEBP', quality=88, method=1)
    return buf.getvalue()

out = sys.stdout.buffer
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    req = json.loads(line)
    wdir, mat, mip, tx, ty = req['webpDir'], req['mat'], int(req['mip']), int(req['tx']), int(req['ty'])
    im_d = load_img(os.path.join(wdir, f'{mat}_diff', f'mip{mip}.webp'))
    im_a = load_img(os.path.join(wdir, f'{mat}_arm', f'mip{mip}.webp'))
    im_n = load_img(os.path.join(wdir, f'{mat}_nor', f'mip{mip}.webp'))
    if im_d is None or im_a is None or im_n is None:
        out.write(struct.pack('<I', 0))
        out.flush()
        continue
    bd = slice_wrapped_136(im_d, tx, ty)
    ba = slice_wrapped_136(im_a, tx, ty)
    bn = slice_wrapped_136(im_n, tx, ty)
    pkt = struct.pack('<III', len(bd), len(ba), len(bn)) + bd + ba + bn
    out.write(struct.pack('<I', len(pkt)))
    out.write(pkt)
    out.flush()
`;

const svtWebpTileCache = new Map();
let webpWorkerProc = null;
let webpWorkerRx = Buffer.alloc(0);
const webpWorkerQueue = [];

function ensureWebpWorker() {
  if (webpWorkerProc && !webpWorkerProc.killed) return webpWorkerProc;
  webpWorkerProc = spawn('python', ['-u', '-c', WEBP_SLICER_PY], { stdio: ['pipe', 'pipe', 'pipe'] });
  webpWorkerProc.stdout.on('data', (chunk) => {
    webpWorkerRx = Buffer.concat([webpWorkerRx, chunk]);
    while (webpWorkerRx.length >= 4 && webpWorkerQueue.length > 0) {
      const len = webpWorkerRx.readUInt32LE(0);
      if (webpWorkerRx.length < 4 + len) break;
      const body = len > 0 ? Buffer.from(webpWorkerRx.subarray(4, 4 + len)) : undefined;
      webpWorkerRx = webpWorkerRx.subarray(4 + len);
      const item = webpWorkerQueue.shift();
      item.resolve(body);
    }
  });
  webpWorkerProc.on('exit', () => {
    webpWorkerProc = null;
    while (webpWorkerQueue.length > 0) {
      webpWorkerQueue.shift().resolve(undefined);
    }
  });
  return webpWorkerProc;
}

function buildSvtWebpTilePacket(webpDir, mat, mip, tx, ty) {
  const key = `${webpDir}|${mat}|${mip}|${tx}|${ty}`;
  const cached = svtWebpTileCache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);
  const proc = ensureWebpWorker();
  return new Promise((resolve) => {
    webpWorkerQueue.push({
      resolve: (buf) => {
        if (buf) {
          if (svtWebpTileCache.size > 4096) svtWebpTileCache.clear();
          svtWebpTileCache.set(key, buf);
        }
        resolve(buf);
      },
    });
    proc.stdin.write(`${JSON.stringify({ webpDir, mat, mip, tx, ty })}\n`);
  });
}

function buildFactoryManifest() {
  const matSpecs = [
    { name: 'modular_factory_facade_brick', prefix: 'brick' },
    { name: 'modular_factory_facade_windows', prefix: 'windows' },
    { name: 'modular_factory_facade_garage', prefix: 'garage' },
    { name: 'modular_factory_facade_brick_doors', prefix: 'doors' },
    { name: 'modular_factory_facade_trim_01', prefix: 'trim_01' },
  ];
  const ddsDir = path.join(FACTORY_RESULTS_DIR, 'dds');
  const webpDir = path.join(FACTORY_RESULTS_DIR, 'mips');
  const ntcDir = path.join(FACTORY_RESULTS_DIR, 'ntc');
  return {
    version: 1,
    materials: matSpecs.map((s) => {
      const ntcPath = path.join(ntcDir, `${s.prefix}.ntc`);
      const hasNtc = fs.existsSync(ntcPath);
      return {
        materialName: s.name,
        albedo: buildPackedMips(
          ddsDir,
          webpDir,
          '/assets/factory',
          s.prefix,
          'diff',
          'bc7-srgb',
          'image-srgb'
        ),
        arm: buildPackedMips(
          ddsDir,
          webpDir,
          '/assets/factory',
          s.prefix,
          'arm',
          'bc7-linear',
          'image-linear'
        ),
        normal: buildPackedMips(
          ddsDir,
          webpDir,
          '/assets/factory',
          s.prefix,
          'nor',
          'bc5-linear',
          'image-linear'
        ),
        fallbackAlbedoUrl: `/assets/factory/textures/modular_factory_facade_${s.prefix}_diff_4k.jpg`,
        fallbackArmUrl: `/assets/factory/textures/modular_factory_facade_${s.prefix}_arm_4k.jpg`,
        fallbackNormalUrl: `/assets/factory/textures/modular_factory_facade_${s.prefix}_nor_gl_4k.jpg`,
        ...(hasNtc
          ? {
              ntcUrl: `/assets/factory/ntc/${s.prefix}.ntc`,
              ntcByteLength: fs.statSync(ntcPath).size,
              svtNtcTileUrlTemplate: `/assets/factory/svt_tile?fmt=ntc&mat=${s.prefix}&mip={mip}&tx={tx}&ty={ty}`,
            }
          : {}),
        svtTileUrlTemplate: `/assets/factory/svt_tile?fmt=bc&mat=${s.prefix}&mip={mip}&tx={tx}&ty={ty}`,
        svtImageTileUrlTemplate: `/assets/factory/svt_tile?fmt=webp&mat=${s.prefix}&mip={mip}&tx={tx}&ty={ty}`,
      };
    }),
  };
}

function buildCamera01Manifest() {
  const matSpecs = [
    { name: 'Camera_01_body', prefix: 'body' },
    { name: 'Camera_01_lens_body', prefix: 'lens_body' },
    { name: 'Camera_01_strap', prefix: 'strap' },
  ];
  const ddsDir = CAMERA_RESULTS_DIR;
  const webpDir = path.join(CAMERA_RESULTS_DIR, 'mips');
  return {
    version: 1,
    materials: matSpecs.map((s) => ({
      materialName: s.name,
      albedo: buildPackedMips(
        ddsDir,
        webpDir,
        '/assets/camera01',
        s.prefix,
        'diff',
        'bc7-srgb',
        'image-srgb'
      ),
      arm: buildPackedMips(
        ddsDir,
        webpDir,
        '/assets/camera01',
        s.prefix,
        'arm',
        'bc7-linear',
        'image-linear'
      ),
      normal: buildPackedMips(
        ddsDir,
        webpDir,
        '/assets/camera01',
        s.prefix,
        'nor',
        'bc5-linear',
        'image-linear'
      ),
      fallbackAlbedoUrl: `/assets/camera01/textures/Camera_01_${s.prefix}_diff_4k.jpg`,
      fallbackArmUrl: `/assets/camera01/textures/Camera_01_${s.prefix}_arm_4k.jpg`,
      fallbackNormalUrl: `/assets/camera01/textures/Camera_01_${s.prefix}_nor_gl_4k.jpg`,
      svtTileUrlTemplate: `/assets/camera01/svt_tile?fmt=bc&mat=${s.prefix}&mip={mip}&tx={tx}&ty={ty}`,
      svtImageTileUrlTemplate: `/assets/camera01/svt_tile?fmt=webp&mat=${s.prefix}&mip={mip}&tx={tx}&ty={ty}`,
    })),
  };
}

function discoverMznBimGroups() {
  if (!fs.existsSync(MZN_BIM_ROOT)) return [];
  const labelMap = {
    china_zun_zup_v6: '9段中国尊 v6 (通用保面积)',
    china_zun_zup_v5: '9段中国尊 v5 (TriStrip)',
    china_zun_zup_v3: '9段中国尊 v3 (旧基线)',
    china_zun_zup: '9段中国尊 Z-up (初版)',
    china_zun: '9段中国尊 Y-up (初版)',
  };
  const priorityOrder = ['china_zun_zup_v6', 'china_zun_zup_v5', 'china_zun_zup_v3', 'china_zun_zup', 'china_zun'];
  const dirs = fs
    .readdirSync(MZN_BIM_ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort((a, b) => {
      const ia = priorityOrder.indexOf(a);
      const ib = priorityOrder.indexOf(b);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      return a.localeCompare(b);
    });
  const groups = [];
  for (const dirName of dirs) {
    const dirPath = path.join(MZN_BIM_ROOT, dirName);
    const sections = [];
    for (const sec of CHINA_ZUN_SECTION_ORDER) {
      const secDir = path.join(dirPath, sec);
      if (!fs.existsSync(secDir) || !fs.statSync(secDir).isDirectory()) continue;
      const manifestFile = fs.readdirSync(secDir).find((f) => f.endsWith('.mzn.json'));
      if (!manifestFile) continue;
      const rootFile = manifestFile.replace(/\.mzn\.json$/, '.root.bin');
      const rootPath = path.join(secDir, rootFile);
      const rootBytes = fs.existsSync(rootPath) ? fs.statSync(rootPath).size : 0;
      sections.push({
        id: sec,
        label: sec,
        url: `/assets/mzn_bim/${dirName}/${sec}/${manifestFile}`,
        rootBytes,
      });
    }
    if (sections.length > 0) {
      groups.push({
        id: dirName,
        label: labelMap[dirName] ?? `${dirName} (${sections.length}段)`,
        sections,
      });
    }
  }
  return groups;
}

function readFileRangeSlice(filePath, rangeHeader) {
  const stat = fs.statSync(filePath);
  const total = stat.size;
  if (typeof rangeHeader === 'string' && total > 0) {
    const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
    if (m) {
      const start = Math.min(total - 1, Math.max(0, Number(m[1])));
      const end = m[2] ? Math.min(total - 1, Math.max(start, Number(m[2]))) : total - 1;
      const len = end - start + 1;
      const buf = Buffer.allocUnsafe(len);
      const fd = fs.openSync(filePath, 'r');
      try {
        let pos = 0;
        while (pos < len) {
          const n = fs.readSync(fd, buf, pos, len - pos, start + pos);
          if (n <= 0) break;
          pos += n;
        }
        return {
          payload: pos === len ? buf : buf.subarray(0, pos),
          statusCode: 206,
          contentRange: `bytes ${start}-${start + pos - 1}/${total}`,
        };
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  return { payload: fs.readFileSync(filePath), statusCode: 200, contentRange: undefined };
}

function startAssetServer(port = 0) {
  const factoryManifestJson = JSON.stringify(buildFactoryManifest(), null, 2);
  const cameraManifestJson = JSON.stringify(buildCamera01Manifest(), null, 2);
  let assetRequests = 0;
  let assetBytes = 0;

  // Shared global virtual-clock bandwidth shaper (zero Windows 15.6ms setTimeout quantization loss!).
  let throttleMbps = 0;
  let throttleRttMs = 0;
  let linkFreeAtMs = 0;
  const gzipCache = new Map();

  function reserveSharedWireMs(bytes) {
    if (throttleMbps <= 0 || bytes <= 0) return 0;
    const wireMs = (bytes * 8) / (throttleMbps * 1000);
    const now = performance.now();
    const start = Math.max(now, linkFreeAtMs);
    const finish = start + wireMs;
    linkFreeAtMs = finish;
    return Math.max(0, finish - now);
  }

  function sendBuffer(
    res,
    data,
    contentType,
    cacheControl,
    applyThrottle,
    rangeHeader,
    acceptEncoding,
    cacheKey
  ) {
    let payload = data;
    let statusCode = 200;
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': cacheControl,
      'Accept-Ranges': 'bytes',
    };
    const isRange = typeof rangeHeader === 'string';
    if (isRange) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
      if (m) {
        const total = data.byteLength;
        const start = Math.min(total - 1, Math.max(0, Number(m[1])));
        const end = m[2] ? Math.min(total - 1, Math.max(start, Number(m[2]))) : total - 1;
        payload = data.subarray(start, end + 1);
        statusCode = 206;
        headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
      }
    } else if (
      cacheKey &&
      typeof acceptEncoding === 'string' &&
      acceptEncoding.includes('gzip') &&
      data.byteLength > 4096
    ) {
      let gz = gzipCache.get(cacheKey);
      if (!gz) {
        gz = zlib.gzipSync(data, { level: 4 });
        gzipCache.set(cacheKey, gz);
      }
      payload = gz;
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = payload.byteLength;
    res.writeHead(statusCode, headers);
    if (!applyThrottle || (throttleMbps <= 0 && throttleRttMs <= 0)) {
      res.end(payload);
      return payload.byteLength;
    }

    // Small/medium responses (<= 256 KiB, e.g. SVT tiles & 512px tails): exact single-shot shared-link scheduling!
    if (payload.byteLength <= 262144) {
      const totalDelay = Math.round(throttleRttMs + reserveSharedWireMs(payload.byteLength));
      if (totalDelay <= 1) {
        res.end(payload);
      } else {
        setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) res.end(payload);
        }, totalDelay);
      }
      return payload.byteLength;
    }

    // Large responses (> 256 KiB, e.g. 7.5 MiB NTC Range / 16 MiB BC7 4K): chunk >= 60ms of wire bandwidth
    // so Windows 15.6ms timer ticks never cap throughput below the configured Mbps!
    const bytesPerSec = throttleMbps > 0 ? (throttleMbps * 1_000_000) / 8 : 1e9;
    const chunkSize = Math.max(131072, Math.ceil(bytesPerSec * 0.06));
    let offset = 0;
    const sendNext = () => {
      if (res.destroyed || res.writableEnded) return;
      if (offset >= payload.byteLength) {
        res.end();
        return;
      }
      const end = Math.min(payload.byteLength, offset + chunkSize);
      const len = end - offset;
      const waitMs = Math.round(reserveSharedWireMs(len));
      const writeChunk = () => {
        if (res.destroyed || res.writableEnded) return;
        const slice = payload.subarray(offset, end);
        offset = end;
        if (!res.write(slice)) {
          res.once('drain', sendNext);
        } else if (offset >= payload.byteLength) {
          res.end();
        } else {
          setImmediate(sendNext);
        }
      };
      if (waitMs > 1) {
        setTimeout(writeChunk, waitMs);
      } else {
        writeChunk();
      }
    };
    if (throttleRttMs > 0) {
      setTimeout(sendNext, throttleRttMs);
    } else {
      sendNext();
    }
    return payload.byteLength;
  }

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = decodeURIComponent(reqUrl.pathname);

    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === '/__throttle') {
      if (reqUrl.searchParams.get('set') === '1') {
        const nextMbps = Number(reqUrl.searchParams.get('mbps'));
        const nextRtt = Number(reqUrl.searchParams.get('rtt'));
        if (Number.isFinite(nextMbps) && nextMbps >= 0) throttleMbps = nextMbps;
        if (Number.isFinite(nextRtt) && nextRtt >= 0) throttleRttMs = nextRtt;
        linkFreeAtMs = performance.now();
      }
      const body = Buffer.from(
        JSON.stringify({ mbps: throttleMbps, rttMs: throttleRttMs, assetRequests, assetBytes }),
        'utf8'
      );
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.byteLength,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (pathname === '/__reset_stats') {
      assetRequests = 0;
      assetBytes = 0;
      res.writeHead(204, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (pathname === '/__mzn_groups') {
      const body = Buffer.from(JSON.stringify({ groups: discoverMznBimGroups() }), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.byteLength,
        'Cache-Control': 'no-store',
      });
      res.end(body);
      return;
    }

    if (
      pathname === '/assets/fort8k/svt_tile' ||
      pathname === '/assets/factory/svt_tile' ||
      pathname === '/assets/camera01/svt_tile'
    ) {
      const fmt = reqUrl.searchParams.get('fmt') ?? 'bc';
      const mat = reqUrl.searchParams.get('mat') ?? '';
      const mip = Number(reqUrl.searchParams.get('mip') ?? '0');
      const tx = Number(reqUrl.searchParams.get('tx') ?? '0');
      const ty = Number(reqUrl.searchParams.get('ty') ?? '0');
      const isFort8k = pathname.includes('/fort8k/');
      const isFactory = pathname.includes('/factory/');
      const maxMip = isFort8k ? 5 : 4;
      const baseGrid = isFort8k ? 64 : 32;
      const grid = mip >= 0 && mip <= maxMip ? baseGrid >> mip : 0;
      const ddsDir = isFort8k
        ? path.join(FORT8K_ENCODED_DIR, 'dds')
        : isFactory
          ? path.join(FACTORY_RESULTS_DIR, 'dds')
          : CAMERA_RESULTS_DIR;
      const webpDir = isFort8k
        ? path.join(FORT8K_ENCODED_DIR, 'mips')
        : isFactory
          ? path.join(FACTORY_RESULTS_DIR, 'mips')
          : path.join(CAMERA_RESULTS_DIR, 'mips');
      if (
        !/^[a-z0-9_]+$/i.test(mat) ||
        grid <= 0 ||
        !Number.isInteger(tx) ||
        !Number.isInteger(ty) ||
        tx < 0 ||
        ty < 0 ||
        tx >= grid ||
        ty >= grid
      ) {
        res.writeHead(400);
        res.end('Invalid SVT tile params');
        return;
      }
      if (fmt === 'ntc') {
        const ntcDir = isFort8k
          ? path.join(FORT8K_ENCODED_DIR, 'ntc')
          : isFactory
            ? path.join(FACTORY_RESULTS_DIR, 'ntc')
            : path.join(CAMERA_RESULTS_DIR, 'ntc');
        const pkt = buildSvtNtcTilePacket(ntcDir, mat, mip, tx, ty);
        if (!pkt) {
          res.writeHead(404);
          res.end('SVT ntc tile source missing');
          return;
        }
        const sentBytes = sendBuffer(
          res,
          pkt,
          'application/octet-stream',
          'public, max-age=86400',
          true,
          req.headers.range
        );
        assetRequests++;
        assetBytes += sentBytes;
        return;
      }
      if (fmt === 'webp') {
        void buildSvtWebpTilePacket(webpDir, mat, mip, tx, ty).then((pkt) => {
          if (!pkt) {
            res.writeHead(404);
            res.end('SVT webp tile source missing');
            return;
          }
          const sentBytes = sendBuffer(
            res,
            pkt,
            'application/octet-stream',
            'public, max-age=86400',
            true,
            req.headers.range
          );
          assetRequests++;
          assetBytes += sentBytes;
        });
        return;
      }
      const pkt = buildSvtTilePacket(ddsDir, mat, mip, tx, ty);
      if (!pkt) {
        res.writeHead(404);
        res.end('SVT tile source missing');
        return;
      }
      const sentBytes = sendBuffer(
        res,
        pkt,
        'application/octet-stream',
        'public, max-age=86400',
        true,
        req.headers.range
      );
      assetRequests++;
      assetBytes += sentBytes;
      return;
    }

    if (
      pathname === '/assets/fort8k/pbr_manifest.json' ||
      pathname === '/assets/factory/pbr_manifest.json' ||
      pathname === '/assets/camera01/pbr_manifest.json'
    ) {
      assetRequests++;
      let buf;
      if (pathname.includes('/fort8k/')) {
        const manifestPath = path.join(FORT8K_ROOT, 'pbr_manifest.json');
        if (!fs.existsSync(manifestPath)) {
          res.writeHead(404);
          res.end('fort8k pbr_manifest.json not found');
          return;
        }
        buf = fs.readFileSync(manifestPath);
      } else {
        buf = Buffer.from(pathname.includes('/factory/') ? factoryManifestJson : cameraManifestJson, 'utf8');
      }
      assetBytes += buf.byteLength;
      sendBuffer(
        res,
        buf,
        'application/json; charset=utf-8',
        'public, max-age=86400',
        false,
        undefined,
        req.headers['accept-encoding'],
        pathname
      );
      return;
    }

    let filePath;
    let isAsset = false;
    let isMznAsset = false;
    if (pathname === '/' || pathname === '/index.html') {
      filePath = path.join(EXAMPLE_DIR, 'index.html');
    } else if (pathname === '/main.js') {
      filePath = path.join(EXAMPLE_DIR, 'main.js');
    } else if (pathname.startsWith('/assets/mzn_bim/')) {
      isAsset = true;
      isMznAsset = true;
      const rel = pathname.slice('/assets/mzn_bim/'.length);
      const resolved = path.resolve(MZN_BIM_ROOT, rel);
      const rootPrefix = path.resolve(MZN_BIM_ROOT) + path.sep;
      if (!resolved.startsWith(rootPrefix)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      filePath = resolved;
    } else if (pathname.startsWith('/assets/mzn/')) {
      isAsset = true;
      isMznAsset = true;
      filePath = path.join(MZN_ROOT, pathname.slice('/assets/mzn/'.length));
    } else if (pathname.startsWith('/assets/fort8k/dds/')) {
      isAsset = true;
      filePath = path.join(FORT8K_ENCODED_DIR, 'dds', path.basename(pathname));
    } else if (pathname.startsWith('/assets/fort8k/ntc/')) {
      isAsset = true;
      filePath = path.join(FORT8K_ENCODED_DIR, 'ntc', path.basename(pathname));
    } else if (pathname.startsWith('/assets/fort8k/mips/')) {
      isAsset = true;
      filePath = path.join(FORT8K_ENCODED_DIR, 'mips', pathname.slice('/assets/fort8k/mips/'.length));
    } else if (pathname.startsWith('/assets/fort8k/textures/')) {
      isAsset = true;
      filePath = path.join(FORT8K_ROOT, 'raw', 'textures', pathname.slice('/assets/fort8k/textures/'.length));
    } else if (pathname.startsWith('/assets/fort8k/')) {
      isAsset = true;
      filePath = path.join(FORT8K_ROOT, pathname.slice('/assets/fort8k/'.length));
    } else if (pathname.startsWith('/assets/factory/dds/')) {
      isAsset = true;
      filePath = path.join(FACTORY_RESULTS_DIR, 'dds', path.basename(pathname));
    } else if (pathname.startsWith('/assets/factory/ntc/')) {
      isAsset = true;
      filePath = path.join(FACTORY_RESULTS_DIR, 'ntc', path.basename(pathname));
    } else if (pathname.startsWith('/assets/factory/mips/')) {
      isAsset = true;
      filePath = path.join(FACTORY_RESULTS_DIR, 'mips', pathname.slice('/assets/factory/mips/'.length));
    } else if (pathname.startsWith('/assets/factory/')) {
      isAsset = true;
      filePath = path.join(FACTORY_MODEL_DIR, pathname.slice('/assets/factory/'.length));
    } else if (pathname.startsWith('/assets/camera01/dds/')) {
      isAsset = true;
      filePath = path.join(CAMERA_RESULTS_DIR, path.basename(pathname));
    } else if (pathname.startsWith('/assets/camera01/mips/')) {
      isAsset = true;
      filePath = path.join(CAMERA_RESULTS_DIR, 'mips', pathname.slice('/assets/camera01/mips/'.length));
    } else if (pathname.startsWith('/assets/camera01/')) {
      isAsset = true;
      filePath = path.join(CAMERA_MODEL_DIR, pathname.slice('/assets/camera01/'.length));
    } else {
      filePath = path.join(DIST_DIR, pathname.replace(/^\/+/, ''));
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      res.end('Not found: ' + pathname);
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    // Apply WAN bandwidth/RTT throttle to texture assets and MZN geometry binaries (.bin/.mzft).
    const isThrottledAsset =
      isAsset &&
      (ext === '.dds' ||
        ext === '.ntc' ||
        ext === '.webp' ||
        ext === '.jpg' ||
        ext === '.png' ||
        (isMznAsset && (ext === '.bin' || ext === '.mzft')));
    const contentType = MIME[ext] ?? 'application/octet-stream';
    const cacheControl = isAsset ? 'public, max-age=86400' : 'no-store';
    let sentBytes;
    if (typeof req.headers.range === 'string') {
      // Read ONLY the requested byte slice for HTTP 206 Range streaming (avoids multi-MiB full-pack reads).
      const sliced = readFileRangeSlice(filePath, req.headers.range);
      if (sliced.statusCode === 206) {
        const payload = sliced.payload;
        res.writeHead(206, {
          'Content-Type': contentType,
          'Cache-Control': cacheControl,
          'Accept-Ranges': 'bytes',
          'Content-Range': sliced.contentRange,
          'Content-Length': payload.byteLength,
        });
        if (!isThrottledAsset || (throttleMbps <= 0 && throttleRttMs <= 0)) {
          res.end(payload);
        } else {
          const totalDelay = Math.round(throttleRttMs + reserveSharedWireMs(payload.byteLength));
          if (totalDelay <= 1) {
            res.end(payload);
          } else {
            setTimeout(() => {
              if (!res.destroyed && !res.writableEnded) res.end(payload);
            }, totalDelay);
          }
        }
        sentBytes = payload.byteLength;
      } else {
        sentBytes = sendBuffer(
          res,
          sliced.payload,
          contentType,
          cacheControl,
          isThrottledAsset,
          undefined,
          req.headers['accept-encoding'],
          undefined
        );
      }
    } else {
      const data = fs.readFileSync(filePath);
      // Do not gzip Zstd-compressed MZN binary files (.root.bin / .pack_*.bin).
      const compressibleKey =
        !isMznAsset && (ext === '.bin' || ext === '.gltf' || ext === '.json') ? filePath : undefined;
      sentBytes = sendBuffer(
        res,
        data,
        contentType,
        cacheControl,
        isThrottledAsset,
        undefined,
        req.headers['accept-encoding'],
        compressibleKey
      );
    }
    if (isAsset) {
      assetRequests++;
      assetBytes += sentBytes;
    }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        getAssetStats: () => ({ assetRequests, assetBytes }),
        resetAssetStats: () => {
          assetRequests = 0;
          assetBytes = 0;
        },
      });
    });
  });
}

async function waitForDemo(page) {
  try {
    await page.waitForFunction(() => Boolean(window.__nanitePbrDemo), null, { timeout: 30000 });
  } catch (err) {
    const statusText = await page.textContent('#status').catch(() => '');
    console.log('[waitForDemo timeout] #status =', statusText);
    throw err;
  }
}

async function waitForMinDimension(page, targetMat, minDim, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await page.evaluate(() => window.__nanitePbrDemo.inspect());
    const mats = snap.gpu?.naniteTextures?.materials ?? [];
    const hit = mats.find((m) => m.name === targetMat);
    if (hit && hit.residentDimension >= minDim && !hit.loading) {
      return snap;
    }
    await page.waitForTimeout(150);
  }
  return await page.evaluate(() => window.__nanitePbrDemo.inspect());
}

async function waitForMaxArrayDimension(page, maxArrayDim, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await page.evaluate(() => window.__nanitePbrDemo.inspect());
    const td = snap.gpu?.naniteTextures;
    if (td && td.arrayDimension <= maxArrayDim && td.activePromotions === 0) {
      return snap;
    }
    await page.waitForTimeout(200);
  }
  return await page.evaluate(() => window.__nanitePbrDemo.inspect());
}

async function runAcceptance() {
  const host = await startAssetServer(0);
  const consoleErrors = [];
  const pageErrors = [];
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: CHROME_PATH,
      headless: false,
      args: [
        '--enable-unsafe-webgpu',
        '--use-angle=d3d11',
        '--enable-features=Vulkan,UseSkiaRenderer',
        '--ignore-gpu-blocklist',
        '--window-size=1360,800',
        ...(process.env.MAPZETA_OFFSCREEN === '1' ? ['--window-position=-2400,-2400'] : []),
      ],
    });
    const context = await browser.newContext({ viewport: { width: 1360, height: 800 } });
    const page = await context.newPage();
    page.on('console', (msg) => {
      console.log(`[browser:${msg.type()}] ${msg.text()}`);
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      console.log(`[pageerror] ${String(err)}`);
      pageErrors.push(String(err));
    });

    // 1. Cold BC7+BC5 streaming load of 4-story FactoryBuilding_4k (Hero view -> must stay at 256/512px, NOT 4K!)
    await page.goto(`${host.url}/?asset=building&mode=bc7&streaming=1&cache=1&globe=1`, {
      waitUntil: 'domcontentloaded',
    });
    await waitForDemo(page);
    await page.waitForTimeout(1400);
    const heroSnap = await page.evaluate(() => window.__nanitePbrDemo.inspect());
    const heroFirstPaintMs = await page.evaluate(() => window.__nanitePbrDemo.firstPaintMs);
    const heroServerStats = host.getAssetStats();
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'mapzeta_building_4k_hero.png') });

    // 2. Closeup on floor 2-3 steel-frame windows -> windows & brick promote to 4K while off-screen ground garage stays 256px!
    await page.evaluate(() => window.__nanitePbrDemo.setPose('windows'));
    const windowsSnap = await waitForMinDimension(page, 'modular_factory_facade_windows', 4096);
    await waitForMinDimension(page, 'modular_factory_facade_brick', 4096);
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'mapzeta_building_4k_windows.png') });

    // 3. Macro closeup on ground-floor exterior roller garage -> garage & adjacent doors promote to 4K!
    await page.evaluate(() => window.__nanitePbrDemo.setPose('macro'));
    const macroSnap = await waitForMinDimension(page, 'modular_factory_facade_garage', 4096);
    await waitForMinDimension(page, 'modular_factory_facade_brick_doors', 4096);
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'mapzeta_building_4k_garage.png') });

    // 4. Closeup on top-floor exterior stone cornice -> trim_01 promotes to 4K while ground garage is off-screen!
    await page.evaluate(() => window.__nanitePbrDemo.setPose('cornice'));
    const corniceSnap = await waitForMinDimension(page, 'modular_factory_facade_trim_01', 4096);
    await page.waitForTimeout(500);
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'mapzeta_building_4k_cornice.png') });

    // 5. Pull back to panoramic Hero -> verify automatic demotion & GPU VRAM array shrink (320 MiB -> <= 5 MiB)!
    await page.evaluate(() => window.__nanitePbrDemo.setPose('hero'));
    const demotedSnap = await waitForMaxArrayDimension(page, 512, 10000);
    await page.waitForTimeout(400);

    const coldServerStats = host.getAssetStats();

    // Wait briefly for cold cache writes to commit before hard F5 reload.
    for (let i = 0; i < 40; i++) {
      const cStats = await page.evaluate(() => window.__nanitePbrDemo.inspectCache());
      if (cStats.entries >= coldServerStats.assetRequests) break;
      await page.waitForTimeout(150);
    }

    // 6. Hard F5 reload on same origin -> verify 0-wire cache warm reload!
    host.resetAssetStats();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForDemo(page);
    await page.evaluate(() => window.__nanitePbrDemo.setPose('macro'));
    const warmSnap = await waitForMinDimension(page, 'modular_factory_facade_garage', 4096);
    const warmFirstPaintMs = await page.evaluate(() => window.__nanitePbrDemo.firstPaintMs);
    const warmServerStats = host.getAssetStats();
    const warmCacheInspect = await page.evaluate(() => window.__nanitePbrDemo.inspectCache());

    // 7. Standard JPG/WebP RGBA8 + TextureMipmapGenerator fallback verification
    await page.goto(`${host.url}/?asset=building&mode=rgba8&streaming=1&cache=0&globe=1`, {
      waitUntil: 'domcontentloaded',
    });
    await waitForDemo(page);
    await page.evaluate(() => window.__nanitePbrDemo.setPose('garage'));
    const rgba8Snap = await waitForMinDimension(page, 'modular_factory_facade_garage', 1024);
    await page.waitForTimeout(600);
    await page.screenshot({ path: path.join(ARTIFACT_DIR, 'mapzeta_building_4k_rgba8.png') });

    const summary = {
      consoleErrors,
      pageErrors,
      heroFirstPaintMs,
      warmFirstPaintMs,
      heroServerStats,
      coldServerStats,
      warmServerStats,
      warmCacheInspect,
      heroTextures: heroSnap.gpu?.naniteTextures,
      windowsTextures: windowsSnap.gpu?.naniteTextures,
      macroTextures: macroSnap.gpu?.naniteTextures,
      corniceTextures: corniceSnap.gpu?.naniteTextures,
      demotedTextures: demotedSnap.gpu?.naniteTextures,
      warmTextures: warmSnap.gpu?.naniteTextures,
      rgba8Textures: rgba8Snap.gpu?.naniteTextures,
    };
    console.log(JSON.stringify(summary, null, 2));

    if (consoleErrors.length > 0 || pageErrors.length > 0) {
      throw new Error(`Console/Page errors: ${JSON.stringify({ consoleErrors, pageErrors })}`);
    }
    if (!heroSnap.gpu?.naniteTextures || heroSnap.gpu.naniteTextures.arrayDimension > 512) {
      throw new Error(
        `Hero panoramic view over-requested textures: arrayDimension=${heroSnap.gpu?.naniteTextures?.arrayDimension}`
      );
    }
    const garageAtWindows = windowsSnap.gpu?.naniteTextures?.materials.find(
      (m) => m.name === 'modular_factory_facade_garage'
    );
    if (!garageAtWindows || garageAtWindows.visible || garageAtWindows.residentDimension > 256) {
      throw new Error(
        `Expected off-screen ground garage to be frustum-culled and stay at 256px during 2nd-floor window closeup, got visible=${garageAtWindows?.visible} dim=${garageAtWindows?.residentDimension}`
      );
    }
    const garageMat = macroSnap.gpu?.naniteTextures?.materials.find(
      (m) => m.name === 'modular_factory_facade_garage'
    );
    if (!garageMat || garageMat.residentDimension < 4096) {
      throw new Error(
        `Expected garage macro closeup to promote to 4096px, got ${garageMat?.residentDimension}`
      );
    }
    if (!demotedSnap.gpu?.naniteTextures || demotedSnap.gpu.naniteTextures.arrayDimension > 512) {
      throw new Error(
        `Expected arrayDimension to demote & shrink <= 512px back at Hero, got ${demotedSnap.gpu?.naniteTextures?.arrayDimension}`
      );
    }
    if (demotedSnap.gpu.naniteTextures.demotionCount < 1) {
      throw new Error('Expected demotionCount >= 1 after pulling back to Hero.');
    }
    if (warmServerStats.assetRequests !== 0) {
      throw new Error(
        `Expected 0 warm-reload asset HTTP requests, got ${warmServerStats.assetRequests} (${warmServerStats.assetBytes} B)`
      );
    }
    if (rgba8Snap.gpu?.naniteTextures?.compressionMode !== 'rgba8') {
      throw new Error('Expected RGBA8 fallback mode to work cleanly.');
    }
  } finally {
    if (browser) await browser.close();
    host.server.close();
  }
}

if (process.argv.includes('--serve')) {
  const port = Number(process.env.PORT ?? 8899);
  const host = await startAssetServer(port);
  console.log(`MapZeta Nanite PBR 4K Building demo running at ${host.url}/`);
} else {
  await runAcceptance();
}
