import type { BoundingSphere } from '@cesium/core';
import type { NormalizedFeatureBoundsPolicy } from '../../../../shared/protocol/FeatureTransformProgramProtocol.js';
import type { NormalizedModelExplodeOptions } from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { NaniteExplodeCullParams } from './NaniteCullPipeline.js';

export interface MutableExplodeCullScratch {
  enabled: boolean;
  mode: 0 | 1 | 2;
  progress: number;
  radius: number;
  spin: number;
  scale: number;
  originEcef: readonly [number, number, number];
  upEcef: readonly [number, number, number];
  layerHeightScale: number;
  manualExpandMeters: number;
  dynNodeBoundsPrevSame: boolean;
  customUnboundedFallback: boolean;
}

export function createExplodeCullScratch(): MutableExplodeCullScratch {
  return {
    enabled: false,
    mode: 0,
    progress: 0,
    radius: 0,
    spin: 0,
    scale: 1,
    originEcef: [0, 0, 0],
    upEcef: [0, 0, 1],
    layerHeightScale: 180,
    manualExpandMeters: 0,
    dynNodeBoundsPrevSame: true,
    customUnboundedFallback: false,
  };
}

/** Populate a pre-allocated NaniteExplodeCullParams scratch record with zero per-frame allocations. */
export function populateExplodeCullParams(
  s: MutableExplodeCullScratch,
  opt: NormalizedModelExplodeOptions | undefined,
  originEcef: readonly [number, number, number],
  upEcef: readonly [number, number, number],
  layerHeightScale: number,
  manualExpandMeters: number,
  dynNodeBoundsPrevSame: boolean,
  customProgramActive: boolean,
  customProgramPolicy: NormalizedFeatureBoundsPolicy | undefined
): NaniteExplodeCullParams {
  const enabled = opt !== undefined && opt.enabled && opt.progress > 1e-5;
  s.enabled = enabled;
  s.mode = enabled ? (opt.mode === 'layered' ? 1 : opt.mode === 'spiral' ? 2 : 0) : 0;
  s.progress = enabled ? opt.progress : 0;
  s.radius = enabled ? opt.radius : 0;
  s.spin = enabled ? opt.spin : 0;
  s.scale = enabled ? opt.scale : 1;
  s.originEcef = originEcef;
  s.upEcef = upEcef;
  s.layerHeightScale = layerHeightScale;
  s.manualExpandMeters = manualExpandMeters;
  s.dynNodeBoundsPrevSame = dynNodeBoundsPrevSame;
  s.customUnboundedFallback =
    customProgramActive &&
    (customProgramPolicy === undefined ||
      customProgramPolicy.mode === 'refit' ||
      customProgramPolicy.mode === 'unbounded');
  return s;
}

/**
 * Compute conservative frustum-test and LOD-scoring bounding spheres under active explode/manual transforms.
 * Matches GPU `explodeScaleSpinFactor` in `common/naniteExplodeBounds.wgsl` without allocating new BoundingSpheres.
 */
export function computeExplodedBoundingSpheres(
  bounds: BoundingSphere,
  explode: NormalizedModelExplodeOptions | undefined,
  originEcef: readonly [number, number, number],
  upEcef: readonly [number, number, number],
  layerHeightScale: number,
  manualPad: number,
  outFrustum: BoundingSphere,
  outLod: BoundingSphere
): void {
  const cx = bounds.center.x;
  const cy = bounds.center.y;
  const cz = bounds.center.z;
  const r = bounds.radius;
  const safeManual = Math.max(0, manualPad);
  if (explode === undefined || !explode.enabled || explode.progress <= 1e-5) {
    outFrustum.center.x = cx;
    outFrustum.center.y = cy;
    outFrustum.center.z = cz;
    outFrustum.radius = r + safeManual;
    outLod.center.x = cx;
    outLod.center.y = cy;
    outLod.center.z = cz;
    outLod.radius = r;
    return;
  }

  const progress = explode.progress;
  const radius = Math.max(0, explode.radius);
  const spin = explode.spin;
  const targetScale = explode.scale;
  const layerScale = Math.max(layerHeightScale, 1.0);
  const ux = upEcef[0];
  const uy = upEcef[1];
  const uz = upEcef[2];

  const rx = cx - originEcef[0];
  const ry = cy - originEcef[1];
  const rz = cz - originEcef[2];
  const relHeight = rx * ux + ry * uy + rz * uz;
  const hx = rx - ux * relHeight;
  const hy = ry - uy * relHeight;
  const hz = rz - uz * relHeight;
  const horizLen = Math.hypot(hx, hy, hz);
  const relLen = Math.hypot(rx, ry, rz);

  const scaleVal = Math.max(1 + (targetScale - 1) * progress, 0.25);
  const effHoriz = Math.max(0, r);
  const effVert = Math.max(0, r);
  const effTotal = Math.max(0, r);
  const hasSpin = Math.abs(spin) > 1e-4 || explode.mode === 'spiral';
  const effSpinAngle =
    Math.abs(spin) > 1e-4 ? Math.abs(progress * spin) : explode.mode === 'spiral' ? progress * 6.2831853 : 0;
  // Exact uncapped ||s * R(theta) - I||_2 upper bound (matches GPU explodeScaleSpinFactor in common/naniteExplodeBounds.wgsl).
  const rotDev = hasSpin
    ? Math.sqrt(
        Math.max(0, scaleVal * scaleVal - 2 * scaleVal * Math.cos(Math.min(effSpinAngle, Math.PI)) + 1)
      )
    : 0;
  const scaleSpinFactor = Math.max(Math.abs(scaleVal - 1), rotDev);
  const localSlack = scaleSpinFactor * effTotal;

  const smoothstep = (edge0: number, edge1: number, x: number): number => {
    const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  };
  const unitDirChordBound = (err: number, baseLen: number): number => {
    if (baseLen <= 1e-6 || err >= baseLen) {
      return 2.0;
    }
    return 2.0 * Math.sin(0.5 * Math.asin(Math.min(1.0, err / baseLen)));
  };

  let dx = 0;
  let dy = 0;
  let dz = 0;
  let spread = 0;
  let ldx = 0;
  let ldy = 0;
  let ldz = 0;
  let hashJitter = 0;

  if (explode.mode === 'radial') {
    const rScale = progress * radius;
    const sMin = Math.min(1, Math.max(0, relLen - effTotal) / (layerScale * 1.15));
    const sMax = Math.min(1, (relLen + effTotal) / (layerScale * 1.15));
    const wMin = 0.25 + 1.15 * sMin * sMin;
    const wMax = 0.25 + 1.15 * sMax * sMax + 0.35;
    const wMid = 0.5 * (wMin + wMax);
    const dirNoise = layerScale * 0.095;
    if (relLen > effTotal + dirNoise) {
      const inv = (rScale * wMid) / relLen;
      dx = rx * inv;
      dy = ry * inv;
      dz = rz * inv;
      const angErr = rScale * wMax * unitDirChordBound(effTotal + dirNoise, relLen);
      spread = rScale * 0.5 * (wMax - wMin) + angErr;
    } else {
      spread = rScale * wMax;
    }
    const shellNorm = Math.min(1, relLen / (layerScale * 1.15));
    const lodW = 0.25 + 1.15 * shellNorm * shellNorm + 0.175;
    const ramp = smoothstep(0, layerScale * 0.05, relLen);
    if (relLen > 1e-4) {
      const inv = (rScale * lodW * ramp) / relLen;
      ldx = rx * inv;
      ldy = ry * inv;
      ldz = rz * inv;
    }
    hashJitter = Math.min(r * 0.5 + 3, rScale * 0.06);
  } else if (explode.mode === 'layered') {
    const vCoeff = (progress * radius * 1.1) / (layerScale * 0.75);
    const vScalar = relHeight * vCoeff;
    const vSpread = effVert * vCoeff;

    const hScale = progress * radius * 0.95;
    const rMin = Math.min(1, Math.max(0, horizLen - effHoriz) / (layerScale * 0.22));
    const rMax = Math.min(1, (horizLen + effHoriz) / (layerScale * 0.22));
    const wMin = 0.15 + 1.25 * rMin * rMin;
    const wMax = 0.15 + 1.25 * rMax * rMax + 0.22;
    const wMid = 0.5 * (wMin + wMax);
    const dirNoise = layerScale * 0.0265;
    let hdx = 0;
    let hdy = 0;
    let hdz = 0;
    let hSpread = 0;
    if (horizLen > effHoriz + dirNoise) {
      const inv = (hScale * wMid) / horizLen;
      hdx = hx * inv;
      hdy = hy * inv;
      hdz = hz * inv;
      const angErr = hScale * wMax * unitDirChordBound(effHoriz + dirNoise, horizLen);
      hSpread = hScale * 0.5 * (wMax - wMin) + angErr;
    } else {
      hSpread = hScale * wMax;
    }
    dx = hdx + ux * vScalar;
    dy = hdy + uy * vScalar;
    dz = hdz + uz * vScalar;
    spread = Math.hypot(hSpread, vSpread);

    const radialNorm = Math.min(1, horizLen / (layerScale * 0.22));
    const lodW = 0.15 + 1.25 * radialNorm * radialNorm + 0.11;
    const ramp = smoothstep(0, layerScale * 0.015, horizLen);
    let lhdx = 0;
    let lhdy = 0;
    let lhdz = 0;
    if (horizLen > 1e-4) {
      const inv = (hScale * lodW * ramp) / horizLen;
      lhdx = hx * inv;
      lhdy = hy * inv;
      lhdz = hz * inv;
    }
    ldx = lhdx + ux * vScalar;
    ldy = lhdy + uy * vScalar;
    ldz = lhdz + uz * vScalar;
    hashJitter = Math.min(r * 0.5 + 3, progress * radius * 0.04);
  } else {
    const vCoeff = (progress * radius * 0.65) / layerScale;
    const vScalar = relHeight * vCoeff;
    const vSpread = effVert * vCoeff + progress * radius * 0.25;

    const hScale = progress * radius * 1.05;
    const rMin = Math.min(1, Math.max(0, horizLen - effHoriz) / (layerScale * 0.22));
    const rMax = Math.min(1, (horizLen + effHoriz) / (layerScale * 0.22));
    const wMin = 0.25 + 1.1 * rMin;
    const wMax = 0.25 + 1.1 * rMax + 0.3;
    const wMid = 0.5 * (wMin + wMax);
    const dirNoise = layerScale * 0.0355;
    const baseTwist = progress * (2.2 + (relHeight / layerScale) * 1.6);
    const twistSpread = Math.abs(baseTwist) * 0.175 + progress * (effVert / layerScale) * 1.6;
    let hdx = 0;
    let hdy = 0;
    let hdz = 0;
    let hSpread = 0;
    let lhdx = 0;
    let lhdy = 0;
    let lhdz = 0;
    if (horizLen > 1e-4) {
      const hDirX = hx / horizLen;
      const hDirY = hy / horizLen;
      const hDirZ = hz / horizLen;
      const rawTx = uy * hDirZ - uz * hDirY + 1e-5;
      const rawTy = uz * hDirX - ux * hDirZ;
      const rawTz = ux * hDirY - uy * hDirX;
      const tLen = Math.hypot(rawTx, rawTy, rawTz) || 1;
      const tx = rawTx / tLen;
      const ty = rawTy / tLen;
      const tz = rawTz / tLen;
      const twistMid = baseTwist * 0.825;
      const ct = Math.cos(twistMid);
      const st = Math.sin(twistMid);
      const swX = hDirX * ct + tx * st;
      const swY = hDirY * ct + ty * st;
      const swZ = hDirZ * ct + tz * st;
      const swLen = Math.hypot(swX, swY, swZ) || 1;
      if (horizLen > effHoriz + dirNoise && twistSpread < 1.35) {
        const inv = (hScale * wMid) / swLen;
        hdx = swX * inv;
        hdy = swY * inv;
        hdz = swZ * inv;
        const angTotal = Math.min(
          twistSpread + Math.asin(Math.min(1.0, (effHoriz + dirNoise) / horizLen)),
          Math.PI
        );
        hSpread = hScale * 0.5 * (wMax - wMin) + 2 * hScale * wMax * Math.sin(0.5 * angTotal);
      } else {
        hSpread = hScale * wMax;
      }
      const radialNorm = Math.min(1, horizLen / (layerScale * 0.22));
      const lodW = 0.25 + 1.1 * radialNorm + 0.15;
      const ramp = smoothstep(0, layerScale * 0.02, horizLen);
      const lInv = (hScale * lodW * ramp) / swLen;
      lhdx = swX * lInv;
      lhdy = swY * lInv;
      lhdz = swZ * lInv;
    } else {
      hSpread = hScale * wMax;
    }
    dx = hdx + ux * vScalar;
    dy = hdy + uy * vScalar;
    dz = hdz + uz * vScalar;
    spread = Math.hypot(hSpread, vSpread);
    ldx = lhdx + ux * vScalar;
    ldy = lhdy + uy * vScalar;
    ldz = lhdz + uz * vScalar;
    hashJitter = Math.min(r * 0.5 + 3, progress * radius * 0.08);
  }

  outFrustum.center.x = cx + dx;
  outFrustum.center.y = cy + dy;
  outFrustum.center.z = cz + dz;
  outFrustum.radius = r + spread + localSlack + safeManual;

  outLod.center.x = cx + ldx;
  outLod.center.y = cy + ldy;
  outLod.center.z = cz + ldz;
  outLod.radius = r * scaleVal + hashJitter;
}
