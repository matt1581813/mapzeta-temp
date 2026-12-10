import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

const SIZE = 1024;
const OUTPUT = resolve(
  process.cwd(),
  'src/render/features/volume/clouds/assets/high_alt_clouds.png'
);
const PREVIEW_DIR = resolve(
  process.cwd(),
  '.ai/subagents_tasks/2026-11-24/horizon-regional-cloud-stage1/phase-a-captures'
);

// Deterministic hash -> unit 2D gradient angle
function hash2(x, y, seed) {
  let h = Math.imul(x, 0x9e3779b9) ^ Math.imul(y, 0x85ebca6b) ^ Math.imul(seed, 0xc2b2ae35);
  h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
  h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
  h = (h ^ (h >>> 16)) >>> 0;
  return h;
}

const GRAD_COUNT = 256;
const GX = new Float32Array(GRAD_COUNT);
const GY = new Float32Array(GRAD_COUNT);
for (let i = 0; i < GRAD_COUNT; i++) {
  const a = (i / GRAD_COUNT) * Math.PI * 2;
  GX[i] = Math.cos(a);
  GY[i] = Math.sin(a);
}

// Tileable 2D quintic Perlin gradient noise with power-of-2 periods (px, py)
function periodicPerlin(u, v, px, py, seed) {
  const x = u * px;
  const y = v * py;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const fx = x - x0;
  const fy = y - y0;
  const wx = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const wy = fy * fy * fy * (fy * (fy * 6 - 15) + 10);

  const mx = px - 1;
  const my = py - 1;
  const ix0 = x0 & mx;
  const iy0 = y0 & my;
  const ix1 = (x0 + 1) & mx;
  const iy1 = (y0 + 1) & my;

  const h00 = hash2(ix0, iy0, seed) & 255;
  const h10 = hash2(ix1, iy0, seed) & 255;
  const h01 = hash2(ix0, iy1, seed) & 255;
  const h11 = hash2(ix1, iy1, seed) & 255;

  const n00 = GX[h00] * fx + GY[h00] * fy;
  const n10 = GX[h10] * (fx - 1) + GY[h10] * fy;
  const n01 = GX[h01] * fx + GY[h01] * (fy - 1);
  const n11 = GX[h11] * (fx - 1) + GY[h11] * (fy - 1);

  const nx0 = n00 + (n10 - n00) * wx;
  const nx1 = n01 + (n11 - n01) * wx;
  return 0.5 + 0.72 * (nx0 + (nx1 - nx0) * wy);
}

// Anisotropic tileable fBm (returns roughly [0, 1])
function fbmPeriodic(u, v, basePx, basePy, octaves, gain, seed) {
  let sum = 0;
  let norm = 0;
  let amp = 1;
  let px = basePx;
  let py = basePy;
  for (let o = 0; o < octaves; o++) {
    sum += amp * periodicPerlin(u, v, px, py, seed + o * 131);
    norm += amp;
    amp *= gain;
    px *= 2;
    py *= 2;
  }
  return sum / norm;
}

// Smoothstep helper
function smoothstep(e0, e1, x) {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

// Minimal lossless PNG encoder (RGBA8 or grayscale RGB8)
const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

function encodePngRGBA(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * (stride + 1);
    raw[rowOff] = 1; // Sub filter for compact lossless PNG
    const srcOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? rgba[srcOff + x - 4] : 0;
      raw[rowOff + 1 + x] = (rgba[srcOff + x] - left) & 0xff;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v * 255)));
}

async function main() {
  const rgba = new Uint8Array(SIZE * SIZE * 4);
  // Also write a 4-quadrant grayscale diagnostic sheet (R/G/B/A) for visual inspection
  const sheet = new Uint8Array(SIZE * SIZE * 4);

  for (let y = 0; y < SIZE; y++) {
    const v = y / SIZE;
    for (let x = 0; x < SIZE; x++) {
      const u = x / SIZE;

      // Isotropic multi-scale curl-like swirling advection (zero preferred X/Y stripe direction)
      const flowX = (fbmPeriodic(u, v, 4, 4, 3, 0.48, 11) - 0.5) * 0.085;
      const flowY = (fbmPeriodic(u, v, 4, 4, 3, 0.48, 29) - 0.5) * 0.085;
      const wu = u + flowX;
      const wv = v + flowY;

      // R: Isotropic Laminar Frontal Sheet & Anvil Billows (1:1 aspect, zero horizontal stripes)
      const rBase = fbmPeriodic(wu, wv, 4, 4, 5, 0.52, 101);
      const rDetail = fbmPeriodic(u - flowY * 0.65, v + flowX * 0.65, 8, 8, 4, 0.50, 211);
      const R = smoothstep(0.18, 0.84, rBase * 0.62 + rDetail * 0.38);

      // G: Multi-Directional Organic Cirrus Wisps (swirled isotropic filaments, zero parallel comb lines)
      const swirlU = u + (fbmPeriodic(u, v, 4, 4, 3, 0.52, 307) - 0.5) * 0.14;
      const swirlV = v + (fbmPeriodic(u, v, 4, 4, 3, 0.52, 401) - 0.5) * 0.14;
      const gA = fbmPeriodic(swirlU, swirlV, 8, 8, 5, 0.54, 503);
      const gB = fbmPeriodic(swirlU + 0.37, swirlV + 0.61, 16, 16, 4, 0.50, 607);
      const ridgeA = 1.0 - Math.abs(gA * 2.0 - 1.0);
      const ridgeB = 1.0 - Math.abs(gB * 2.0 - 1.0);
      const gEnv = smoothstep(0.28, 0.74, fbmPeriodic(wu, wv, 4, 4, 3, 0.50, 709));
      const G = smoothstep(0.14, 0.90, (ridgeA * ridgeA * 0.60 + ridgeB * 0.40) * (0.48 + 0.52 * gEnv));

      // B: Isotropic Cohesive Stratosphere Cloud Waves (1:1 rolling cloud billows, zero dots or stripes)
      const bMacro = fbmPeriodic(wu, wv, 8, 8, 4, 0.52, 811);
      const bMid = fbmPeriodic(u + flowY * 0.55, v - flowX * 0.55, 16, 16, 4, 0.48, 919);
      const bBillow = 1.0 - Math.pow(Math.abs(bMacro * 2.0 - 1.0), 1.35) * 0.32;
      const B = smoothstep(0.18, 0.86, bMacro * 0.54 + bMid * 0.30 + bBillow * 0.16);

      // A: Isotropic Soft Macro Cloud-Deck Modulation (1:1 cohesive patches for soft edge feathering)
      const aLow = fbmPeriodic(wu, wv, 4, 4, 4, 0.50, 1031);
      const aMid = fbmPeriodic(u, v, 8, 8, 3, 0.48, 1151);
      const A = smoothstep(0.16, 0.84, aLow * 0.70 + aMid * 0.30);

      const idx = (y * SIZE + x) * 4;
      rgba[idx] = clampByte(R);
      rgba[idx + 1] = clampByte(G);
      rgba[idx + 2] = clampByte(B);
      rgba[idx + 3] = clampByte(A);
    }
  }

  // Build 2x2 channel preview (top-left R, top-right G, bottom-left B, bottom-right A)
  const half = SIZE >> 1;
  for (let y = 0; y < half; y++) {
    for (let x = 0; x < half; x++) {
      const src = ((y * 2) * SIZE + (x * 2)) * 4;
      const channels = [
        [0, 0, rgba[src]],
        [half, 0, rgba[src + 1]],
        [0, half, rgba[src + 2]],
        [half, half, rgba[src + 3]],
      ];
      for (const [ox, oy, val] of channels) {
        const dst = ((oy + y) * SIZE + (ox + x)) * 4;
        sheet[dst] = val;
        sheet[dst + 1] = val;
        sheet[dst + 2] = val;
        sheet[dst + 3] = 255;
      }
    }
  }

  const png = encodePngRGBA(SIZE, SIZE, rgba);
  const sha256 = createHash('sha256').update(png).digest('hex');
  await mkdir(dirname(OUTPUT), { recursive: true });
  await writeFile(OUTPUT, png);
  await mkdir(PREVIEW_DIR, { recursive: true });
  await writeFile(resolve(PREVIEW_DIR, 'high_alt_clouds_channels.png'), encodePngRGBA(SIZE, SIZE, sheet));
  console.log(JSON.stringify({ path: OUTPUT, width: SIZE, height: SIZE, bytes: png.length, sha256 }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
