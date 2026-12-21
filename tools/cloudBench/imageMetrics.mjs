/**
 * Zero-dependency PNG decoder and region-aware PSNR / SSIM / dark-quantization metrics
 * for MapZeta volumetric cloud regression gates (M0–M4).
 */

import { inflateSync } from 'node:zlib';
import { readFile } from 'node:fs/promises';

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode an 8-bit RGB or RGBA PNG buffer into flat Uint8Array RGBA pixels. */
export function decodePng(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) {
      throw new Error('Not a valid PNG buffer');
    }
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks = [];
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }
  if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
    throw new Error(`Unsupported PNG format: bitDepth=${bitDepth}, colorType=${colorType}`);
  }
  const bpp = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idatChunks));
  const stride = width * bpp;
  const recon = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const rowOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const f = raw[src++];
      const a = x >= bpp ? recon[rowOff + x - bpp] : 0;
      const b = y > 0 ? recon[rowOff - stride + x] : 0;
      const c = x >= bpp && y > 0 ? recon[rowOff - stride + x - bpp] : 0;
      let v = f;
      if (filter === 1) v = (f + a) & 255;
      else if (filter === 2) v = (f + b) & 255;
      else if (filter === 3) v = (f + ((a + b) >> 1)) & 255;
      else if (filter === 4) v = (f + paethPredictor(a, b, c)) & 255;
      recon[rowOff + x] = v;
    }
  }
  if (bpp === 4) {
    return { width, height, rgba: recon };
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < recon.length; i += 3, j += 4) {
    rgba[j] = recon[i];
    rgba[j + 1] = recon[i + 1];
    rgba[j + 2] = recon[i + 2];
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

export async function readPng(path) {
  return decodePng(await readFile(path));
}

/**
 * Compute RGB PSNR (dB), luminance SSIM (8x8 window mean), and max channel delta
 * within an optional normalized ROI `{ x0, y0, x1, y1 }` in `[0, 1]`.
 */
export function compareImages(ref, cand, roi = { x0: 0, y0: 0, x1: 1, y1: 1 }) {
  if (ref.width !== cand.width || ref.height !== cand.height) {
    throw new Error(`Dimension mismatch: ${ref.width}x${ref.height} vs ${cand.width}x${cand.height}`);
  }
  const w = ref.width;
  const h = ref.height;
  const x0 = Math.max(0, Math.floor(roi.x0 * w));
  const y0 = Math.max(0, Math.floor(roi.y0 * h));
  const x1 = Math.min(w, Math.ceil(roi.x1 * w));
  const y1 = Math.min(h, Math.ceil(roi.y1 * h));
  let sse = 0;
  let count = 0;
  let maxAbsDiff = 0;
  let absSum = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs(ref.rgba[idx + c] - cand.rgba[idx + c]);
        sse += d * d;
        absSum += d;
        if (d > maxAbsDiff) maxAbsDiff = d;
      }
      count += 3;
    }
  }
  const mse = sse / Math.max(1, count);
  const psnr = mse <= 1e-12 ? 99.0 : 10 * Math.log10((255 * 255) / mse);
  const mae = absSum / Math.max(1, count);

  // 8x8 luminance SSIM over ROI
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  let ssimSum = 0;
  let blocks = 0;
  const lum = (rgba, idx) => 0.2126 * rgba[idx] + 0.7152 * rgba[idx + 1] + 0.0722 * rgba[idx + 2];
  for (let by = y0; by + 8 <= y1; by += 8) {
    for (let bx = x0; bx + 8 <= x1; bx += 8) {
      let sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      for (let dy = 0; dy < 8; dy++) {
        for (let dx = 0; dx < 8; dx++) {
          const idx = ((by + dy) * w + (bx + dx)) * 4;
          const a = lum(ref.rgba, idx);
          const b = lum(cand.rgba, idx);
          sx += a; sy += b; sxx += a * a; syy += b * b; sxy += a * b;
        }
      }
      const n = 64;
      const mx = sx / n;
      const my = sy / n;
      const vx = Math.max(0, sxx / n - mx * mx);
      const vy = Math.max(0, syy / n - my * my);
      const cov = sxy / n - mx * my;
      const num = (2 * mx * my + C1) * (2 * cov + C2);
      const den = (mx * mx + my * my + C1) * (vx + vy + C2);
      ssimSum += num / den;
      blocks++;
    }
  }
  const ssim = blocks > 0 ? ssimSum / blocks : 1.0;
  return {
    psnr: Number(psnr.toFixed(2)),
    ssim: Number(ssim.toFixed(5)),
    mae: Number(mae.toFixed(3)),
    maxAbsDiff,
  };
}

/** Measure low-luminance unique code levels and dark-band smoothness for moonlit night gates. */
export function inspectNightQuantization(img, roi = { x0: 0, y0: 0, x1: 1, y1: 0.7 }) {
  const w = img.width;
  const h = img.height;
  const x0 = Math.max(0, Math.floor(roi.x0 * w));
  const y0 = Math.max(0, Math.floor(roi.y0 * h));
  const x1 = Math.min(w, Math.ceil(roi.x1 * w));
  const y1 = Math.min(h, Math.ceil(roi.y1 * h));
  const hist = new Uint32Array(256);
  let total = 0;
  let lumSum = 0;
  let zeroPixels = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * w + x) * 4;
      const r = img.rgba[idx], g = img.rgba[idx + 1], b = img.rgba[idx + 2];
      const l = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b);
      hist[l]++;
      lumSum += l;
      if (r === 0 && g === 0 && b === 0) zeroPixels++;
      total++;
    }
  }
  let distinctDarkLevels = 0;
  for (let i = 1; i <= 48; i++) {
    if (hist[i] > 0) distinctDarkLevels++;
  }
  return {
    meanLum: Number((lumSum / Math.max(1, total)).toFixed(2)),
    zeroPct: Number(((zeroPixels / Math.max(1, total)) * 100).toFixed(2)),
    distinctDarkLevels1to48: distinctDarkLevels,
  };
}
