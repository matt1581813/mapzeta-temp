import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  V2_BRICK_BUFFER_BYTES,
  V2_FAR_BX,
  V2_FAR_BY,
  V2_FAR_BZ,
  V2_NEAR_BX,
  V2_NEAR_BY,
  V2_NEAR_BZ,
  V2_PARAMS_BYTES,
  V2_TOTAL_BRICKS,
} from '../../../../src/render/features/volume/unifiedClouds/cache/CloudVolumeCache.js';
import { CLOUD_PHASE2_SLOT_BUDGET } from '../../../../src/render/features/volume/unifiedClouds/core/CloudPipelineLibrary.js';

function evalVectorPotential(px: number, py: number, pz: number): [number, number, number] {
  const tau = 6.28318530718;
  const ax = px * tau;
  const ay = py * tau;
  const az = pz * tau;
  const psiX =
    0.52 * Math.sin(ay * 2 + Math.cos(az * 2)) +
    0.28 * Math.cos(az * 4 - ax * 2) +
    0.14 * Math.sin(ax * 4 + ay * 4 + az * 2) +
    0.06 * Math.cos(ay * 6 - az * 4 + 0.7);
  const psiY =
    0.52 * Math.sin(az * 2 + Math.cos(ax * 2)) +
    0.28 * Math.cos(ax * 4 - ay * 2) +
    0.14 * Math.sin(ay * 4 + az * 4 + ax * 2) +
    0.06 * Math.cos(az * 6 - ax * 4 + 1.3);
  const psiZ =
    0.52 * Math.sin(ax * 2 + Math.cos(ay * 2)) +
    0.28 * Math.cos(ay * 4 - az * 2) +
    0.14 * Math.sin(az * 4 + ax * 4 + ay * 2) +
    0.06 * Math.cos(ax * 6 - ay * 4 + 2.1);
  return [psiX, psiY, psiZ];
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

test('CloudPipelineLibrary Phase 2 strictly locks ucMarchV2 <= 9/10 slots and <= 6 static variants', () => {
  assert.equal(CLOUD_PHASE2_SLOT_BUDGET.marchV2Standalone.group1Textures, 8);
  assert.equal(CLOUD_PHASE2_SLOT_BUDGET.marchV2Standalone.group2Textures, 1);
  assert.equal(CLOUD_PHASE2_SLOT_BUDGET.marchV2Standalone.totalSampledTextures, 9);
  assert.ok(CLOUD_PHASE2_SLOT_BUDGET.marchV2Standalone.totalSampledTextures <= 9);

  assert.equal(CLOUD_PHASE2_SLOT_BUDGET.marchV2Scene.group1Textures, 8);
  assert.equal(CLOUD_PHASE2_SLOT_BUDGET.marchV2Scene.group2Textures, 2);
  assert.equal(CLOUD_PHASE2_SLOT_BUDGET.marchV2Scene.totalSampledTextures, 10);
  assert.ok(CLOUD_PHASE2_SLOT_BUDGET.marchV2Scene.totalSampledTextures <= 10);

  assert.ok(CLOUD_PHASE2_SLOT_BUDGET.v2StaticMarchVariantsPerMode <= 3);
  assert.ok(CLOUD_PHASE2_SLOT_BUDGET.v2StaticMarchVariantsTotal <= 6);
});

test('CloudVolumeCache constants satisfy WebGPU 256-byte dynamic UBO alignment and exact brick indexing', () => {
  assert.equal(V2_PARAMS_BYTES % 256, 0, 'UcV2Params must be a multiple of 256 B for dynamic offsets');
  assert.equal(V2_NEAR_BX * V2_NEAR_BY * V2_NEAR_BZ, 4400);
  assert.equal(V2_FAR_BX * V2_FAR_BY * V2_FAR_BZ, 3200);
  assert.equal(V2_TOTAL_BRICKS, 7600);
  assert.equal(V2_BRICK_BUFFER_BYTES, 7600 * 8);
});

test('Cloud v2 WGSL modules enforce Core-legal storage formats and exact binding counts', () => {
  const shaderRoot = resolve(process.cwd(), 'src/render/features/volume/unifiedClouds/shaders');
  const marchSrc = readFileSync(resolve(shaderRoot, 'unifiedCloudV2March.wgsl'), 'utf8');
  const brickSrc = readFileSync(resolve(shaderRoot, 'unifiedCloudV2BrickReduce.wgsl'), 'utf8');
  const lightSrc = readFileSync(resolve(shaderRoot, 'unifiedCloudV2LightBake.wgsl'), 'utf8');

  // Count sampled texture declarations in ucMarchV2 @group(1) and @group(2).
  const g1Textures = marchSrc.match(/@group\(1\)\s+@binding\(\d+\)\s+var\s+\w+:\s+texture_/g) ?? [];
  const g2Textures = marchSrc.match(/@group\(2\)\s+@binding\(\d+\)\s+var\s+\w+:\s+texture_/g) ?? [];
  assert.equal(g1Textures.length, 8, 'ucMarchV2 @group(1) must declare exactly 8 sampled textures');
  assert.equal(g2Textures.length, 1, 'ucMarchV2 @group(2) base must declare exactly 1 sampled texture');

  // Verify zero illegal WebGPU Core rg16float/r16float storage textures across v2 shaders.
  for (const [name, src] of [
    ['march', marchSrc],
    ['brick', brickSrc],
    ['light', lightSrc],
  ] as const) {
    assert.equal(
      src.includes('texture_storage_3d<rg16float'),
      false,
      `${name} must not use rg16float storage`
    );
    assert.equal(
      src.includes('texture_storage_2d<rg16float'),
      false,
      `${name} must not use rg16float storage`
    );
    assert.equal(src.includes('texture_storage_3d<r16float'), false, `${name} must not use r16float storage`);
  }

  // Verify 64-thread workgroup cooperative brick reduction.
  assert.ok(brickSrc.includes('@workgroup_size(8, 8, 1)'));
  assert.ok(brickSrc.includes('var<workgroup>'));
  assert.ok(lightSrc.includes('ucV2EvalMacroExpectedSigma'));

  // Verify continuous sub-voxel wind advection shift and close-range cloud fly-through refinement are wired.
  const commonSrc = readFileSync(resolve(shaderRoot, 'unifiedCloudV2Common.wgsl'), 'utf8');
  const cacheSrc = readFileSync(
    resolve(process.cwd(), 'src/render/features/volume/unifiedClouds/cache/CloudVolumeCache.ts'),
    'utf8'
  );
  assert.ok(commonSrc.includes('windShift: vec4f'));
  assert.ok(cacheSrc.includes('windShiftGx'));
  assert.ok(marchSrc.includes('nearCamFade'));
});

test('discrete central-difference curl from ucDcEvalVectorPotential is strictly divergence-free under 8-bit quantization', () => {
  const n = 32;
  const h = 1 / n;
  const field = new Float32Array(n * n * n * 3);

  for (let z = 0; z < n; z++) {
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const ux = (x + 0.5) * h;
        const uy = (y + 0.5) * h;
        const uz = (z + 0.5) * h;
        const pxP = evalVectorPotential(ux + h, uy, uz);
        const pxM = evalVectorPotential(ux - h, uy, uz);
        const pyP = evalVectorPotential(ux, uy + h, uz);
        const pyM = evalVectorPotential(ux, uy - h, uz);
        const pzP = evalVectorPotential(ux, uy, uz + h);
        const pzM = evalVectorPotential(ux, uy, uz - h);
        const dPsiDx: [number, number, number] = [
          (pxP[0] - pxM[0]) / (2 * h),
          (pxP[1] - pxM[1]) / (2 * h),
          (pxP[2] - pxM[2]) / (2 * h),
        ];
        const dPsiDy: [number, number, number] = [
          (pyP[0] - pyM[0]) / (2 * h),
          (pyP[1] - pyM[1]) / (2 * h),
          (pyP[2] - pyM[2]) / (2 * h),
        ];
        const dPsiDz: [number, number, number] = [
          (pzP[0] - pzM[0]) / (2 * h),
          (pzP[1] - pzM[1]) / (2 * h),
          (pzP[2] - pzM[2]) / (2 * h),
        ];
        const cx = dPsiDy[2] - dPsiDz[1];
        const cy = dPsiDz[0] - dPsiDx[2];
        const cz = dPsiDx[1] - dPsiDy[0];
        // Emulate rgba8unorm quantization and decode.
        const q = (v: number): number =>
          Math.round(Math.max(0, Math.min(1, v * 0.024 + 0.5)) * 255) / 255 - 0.5;
        const idx = ((z * n + y) * n + x) * 3;
        field[idx] = q(cx);
        field[idx + 1] = q(cy);
        field[idx + 2] = q(cz);
      }
    }
  }

  let divSqSum = 0;
  let magSqSum = 0;
  const at = (x: number, y: number, z: number, c: number): number => {
    const wx = ((x % n) + n) % n;
    const wy = ((y % n) + n) % n;
    const wz = ((z % n) + n) % n;
    return field[((wz * n + wy) * n + wx) * 3 + c]!;
  };
  for (let z = 0; z < n; z++) {
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const duDx = (at(x + 1, y, z, 0) - at(x - 1, y, z, 0)) / 2;
        const dvDy = (at(x, y + 1, z, 1) - at(x, y - 1, z, 1)) / 2;
        const dwDz = (at(x, y, z + 1, 2) - at(x, y, z - 1, 2)) / 2;
        const div = duDx + dvDy + dwDz;
        divSqSum += div * div;
        const u = at(x, y, z, 0);
        const v = at(x, y, z, 1);
        const w = at(x, y, z, 2);
        magSqSum += u * u + v * v + w * w;
      }
    }
  }
  const rmsDivRatio = Math.sqrt(divSqSum / Math.max(1e-12, magSqSum));
  assert.ok(rmsDivRatio < 0.015, `Expected quantized curl divergence ratio < 0.015, got ${rmsDivRatio}`);
});

test('3-point Gauss-Hermite + Jensen clumping extinction captures thin-rim convex density monotonically', () => {
  const evalExpected = (phi: number, peakSig: number, amp: number): number => {
    if (peakSig <= 1e-6 || phi + 0.34 * amp <= 0) {
      return 0;
    }
    const mu = phi + 0.0216 * amp;
    const spread = 0.0674 * amp;
    const dLo = smoothstep(0, 0.28, mu - spread) * peakSig;
    const dMd = smoothstep(0, 0.28, mu) * peakSig;
    const dHi = smoothstep(0, 0.28, mu + spread) * peakSig;
    const eSig = (dLo + 4 * dMd + dHi) / 6;
    const eSig2 = (dLo * dLo + 4 * dMd * dMd + dHi * dHi) / 6;
    const varSig = Math.max(0, eSig2 - eSig * eSig);
    return Math.max(0, eSig - 0.5 * varSig * 220);
  };

  assert.equal(evalExpected(-0.6, 0.055, 0.85), 0);
  // Thin convex rim at phi = -0.04 must produce positive expected extinction (fixing +37% grazing bias).
  const rimSig = evalExpected(-0.04, 0.055, 0.85);
  assert.ok(rimSig > 0 && rimSig < 0.02, `Expected small positive rim extinction, got ${rimSig}`);
  // Monotonic across core transition.
  let prev = 0;
  for (const phi of [-0.08, -0.04, 0.0, 0.06, 0.14, 0.25, 0.45]) {
    const cur = evalExpected(phi, 0.055, 0.85);
    assert.ok(cur >= prev - 1e-9, `Non-monotonic at phi=${phi}: ${cur} < ${prev}`);
    prev = cur;
  }
});
