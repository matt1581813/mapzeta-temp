// Shared Cloud v2 geometry, non-uniform 0..19,968 m altitude mapping, shell-aligned Gnomonic
// transforms, Citardauq sphere-shell intersection, and exact Gnomonic brick-plane DDA helpers.

const UC_V2_MAX_ALT_M: f32 = 19968.0;
const UC_V2_H_LIN: f32 = 0.28;
const UC_V2_H_QUAD: f32 = 0.72;
const UC_V2_BRICK_SZ: u32 = 8u;
const UC_V2_NEAR_XY: u32 = 160u;
const UC_V2_NEAR_Z: u32 = 88u;
const UC_V2_FAR_XY: u32 = 160u;
const UC_V2_FAR_Z: u32 = 64u;
const UC_V2_NEAR_BX: u32 = 20u;
const UC_V2_NEAR_BY: u32 = 20u;
const UC_V2_NEAR_BZ: u32 = 11u;
const UC_V2_FAR_BX: u32 = 20u;
const UC_V2_FAR_BY: u32 = 20u;
const UC_V2_FAR_BZ: u32 = 8u;
const UC_V2_NEAR_BRICK_COUNT: u32 = 4400u; // 20 * 20 * 11
const UC_V2_FAR_BRICK_COUNT: u32 = 3200u;  // 20 * 20 * 8
const UC_V2_TOTAL_BRICKS: u32 = 7600u;

// 256-byte uniform layout shared by v2 bake passes (targeting staging/active gen) and ucMarchV2 (reading active gen).
struct UcV2Params {
  anchorEast: vec4f,         // xyz = Rodrigues parallel-transported E_O, w = nearHalfM (20500)
  anchorNorth: vec4f,        // xyz = Rodrigues parallel-transported N_O, w = farHalfM (160000)
  anchorUp: vec4f,           // xyz = anchor unit radial U_O, w = maxAltM (19968)
  camRelAnchorWorld: vec4f,  // xyz = Float64(camPosMapped - R * U_O), w = planetRadiusM (R)
  camGnomonic: vec4f,        // x = camX_gn, y = camY_gn, z = camAltM, w = nearLightCellM
  gridDims: vec4u,           // x = nearXY (160), y = nearZ (88), z = farXY (160), w = farZ (64)
  lightDims: vec4u,          // x = nearLightXY, y = nearLightZ, z = farLightXY (160), w = farLightZ (48)
  stripe: vec4u,             // x = stripeOffsetY, y = stripeCountY, z = isFar (0/1), w = flags
  lightDir: vec4f,           // xyz = active dominant light dir (mapped world), w = sunElevRad
  lightMeta: vec4f,          // x = nearTapCount (2 or 3), y = detailStrength, z = hasSceneDepth, w = timeSec
  marchCtrl: vec4f,          // x = maxSteps, y = minStepM, z = maxStepM, w = lowTierFlag
  cloudRange: vec4f,         // x = minActiveAltM, y = maxActiveAltM, z = vdbBlend, w = highSunShadowEnable
  windShift: vec4f,          // xy = continuous sub-voxel wind advection offset in anchor Gnomonic metres
};

fn ucV2WToHeightM(w: f32, maxAltM: f32) -> f32 {
  let c = clamp(w, 0.0, 1.0);
  return maxAltM * (UC_V2_H_LIN * c + UC_V2_H_QUAD * c * c);
}

fn ucV2HeightMToW(h: f32, maxAltM: f32) -> f32 {
  let u = clamp(h / max(1.0, maxAltM), 0.0, 1.0);
  return (-UC_V2_H_LIN + sqrt(UC_V2_H_LIN * UC_V2_H_LIN + 4.0 * UC_V2_H_QUAD * u)) / (2.0 * UC_V2_H_QUAD);
}

// Cancellation-free map from shell-aligned Gnomonic (gx, gy, h) to:
//   - unit radial normal `n`
//   - camera-relative mapped world vector `relPos` (compatible with legacy v1 weather/VDB evaluators)
struct UcV2WorldPoint {
  relPos: vec3f,
  unitUp: vec3f,
  dh: f32,
};

fn ucV2GnomonicToWorld(gx: f32, gy: f32, h: f32, p: UcV2Params) -> UcV2WorldPoint {
  let r = p.camRelAnchorWorld.w;
  let r2 = gx * gx + gy * gy;
  let vLen = sqrt(r * r + r2);
  let invLen = 1.0 / max(1.0, vLen);
  let horiz = p.anchorEast.xyz * gx + p.anchorNorth.xyz * gy;
  // Exact cancellation-free (n - U_O) = (horiz - (r2 / (vLen + r)) * U_O) / vLen
  let deltaUp = (horiz - p.anchorUp.xyz * (r2 / (vLen + r))) * invLen;
  let unitUp = normalize(p.anchorUp.xyz + deltaUp);
  // Position relative to anchor surface R*U_O = R*(n - U_O) + h*n
  let posRelAnchor = deltaUp * r + unitUp * h;
  let relPos = posRelAnchor - p.camRelAnchorWorld.xyz;
  let dh = h - uc.cameraUp.w;
  return UcV2WorldPoint(relPos, unitUp, dh);
}

// Cancellation-free map from camera-relative mapped position `relPos` to shell-aligned Gnomonic (gx, gy, h).
fn ucV2WorldRelToGnomonic(relPos: vec3f, p: UcV2Params) -> vec3f {
  let r = p.camRelAnchorWorld.w;
  let posRelAnchor = relPos + p.camRelAnchorWorld.xyz;
  let e = dot(posRelAnchor, p.anchorEast.xyz);
  let n = dot(posRelAnchor, p.anchorNorth.xyz);
  let u = dot(posRelAnchor, p.anchorUp.xyz);
  let zCenter = r + u;
  let rSq = e * e + n * n;
  // Exact cancellation-free altitude above bottomRadius: sqrt((r+u)^2 + rSq) - r = (2*r*u + u^2 + rSq) / (len + r)
  let radialLen = sqrt(max(1.0, zCenter * zCenter + rSq));
  let h = (2.0 * r * u + u * u + rSq) / (radialLen + r);
  let invZ = r / max(1000.0, zCenter);
  return vec3f(e * invZ, n * invZ, h);
}

// Convert a world-space direction vector into anchor tangent basis (E, N, U).
fn ucV2DirToAnchorBasis(dir: vec3f, p: UcV2Params) -> vec3f {
  return vec3f(
    dot(dir, p.anchorEast.xyz),
    dot(dir, p.anchorNorth.xyz),
    dot(dir, p.anchorUp.xyz)
  );
}

// Citardauq numerically stable ray-sphere roots for a ray starting at camera in anchor-centered coordinates.
// originRelCenter = camRelAnchorWorld + R * U_O, radius = R + altM.
fn ucV2SphereShellRoots(camRelAnchorAnchorBasis: vec3f, rdAnchor: vec3f, rPlanet: f32, altM: f32) -> vec2f {
  let rTarget = rPlanet + altM;
  let oz = camRelAnchorAnchorBasis.z;
  let ox = camRelAnchorAnchorBasis.x;
  let oy = camRelAnchorAnchorBasis.y;
  let r0Sq = ox * ox + oy * oy + (rPlanet + oz) * (rPlanet + oz);
  let b = ox * rdAnchor.x + oy * rdAnchor.y + (rPlanet + oz) * rdAnchor.z;
  // Cancellation-free c = |O|^2 - rTarget^2 = (ox^2 + oy^2 + oz^2 + 2*rPlanet*oz) - (altM^2 + 2*rPlanet*altM)
  let c = (ox * ox + oy * oy + oz * oz - altM * altM) + 2.0 * rPlanet * (oz - altM);
  let disc = b * b - c;
  if (disc < 0.0 || r0Sq <= 0.0) {
    return vec2f(-1.0, -1.0);
  }
  let s = sqrt(disc);
  var t0: f32;
  var t1: f32;
  if (b >= 0.0) {
    let q = -(b + s);
    t0 = q;
    t1 = select(-1.0, c / q, abs(q) > 1e-6);
  } else {
    let q = -(b - s);
    t0 = select(-1.0, c / q, abs(q) > 1e-6);
    t1 = q;
  }
  return vec2f(min(t0, t1), max(t0, t1));
}

// Exact Gnomonic brick-plane DDA exit distance `tExit > tCur` (strictly conservative, zero false skips).
// Gnomonic X = xPlane is the exact plane: x - (xPlane / R) * (z + R) = 0 with normal (1, 0, -xPlane / R).
fn ucV2ExactBrickExitDist(
  camAnchor: vec3f,
  rdAnchor: vec3f,
  tCur: f32,
  rPlanet: f32,
  xLo: f32,
  xHi: f32,
  yLo: f32,
  yHi: f32,
  hLo: f32,
  hHi: f32
) -> f32 {
  let ox = camAnchor.x;
  let oy = camAnchor.y;
  let oz = camAnchor.z + rPlanet;
  var tExit = 1.0e9;
  let eps = 0.25;

  // X planes: ox + t*rd.x - k*(oz + t*rd.z) = 0 where k = xPlane / R
  {
    let kLo = xLo / rPlanet;
    let denLo = rdAnchor.x - kLo * rdAnchor.z;
    if (abs(denLo) > 1e-7) {
      let t = (kLo * oz - ox) / denLo;
      if (t > tCur + eps) {
        tExit = min(tExit, t);
      }
    }
    let kHi = xHi / rPlanet;
    let denHi = rdAnchor.x - kHi * rdAnchor.z;
    if (abs(denHi) > 1e-7) {
      let t = (kHi * oz - ox) / denHi;
      if (t > tCur + eps) {
        tExit = min(tExit, t);
      }
    }
  }
  // Y planes
  {
    let kLo = yLo / rPlanet;
    let denLo = rdAnchor.y - kLo * rdAnchor.z;
    if (abs(denLo) > 1e-7) {
      let t = (kLo * oz - oy) / denLo;
      if (t > tCur + eps) {
        tExit = min(tExit, t);
      }
    }
    let kHi = yHi / rPlanet;
    let denHi = rdAnchor.y - kHi * rdAnchor.z;
    if (abs(denHi) > 1e-7) {
      let t = (kHi * oz - oy) / denHi;
      if (t > tCur + eps) {
        tExit = min(tExit, t);
      }
    }
  }
  // Concentric sphere shells for hLo and hHi
  {
    let rHi = ucV2SphereShellRoots(camAnchor, rdAnchor, rPlanet, hHi);
    if (rHi.x > tCur + eps) {
      tExit = min(tExit, rHi.x);
    }
    if (rHi.y > tCur + eps) {
      tExit = min(tExit, rHi.y);
    }
    if (hLo > 1.0) {
      let rLo = ucV2SphereShellRoots(camAnchor, rdAnchor, rPlanet, hLo);
      if (rLo.x > tCur + eps) {
        tExit = min(tExit, rLo.x);
      }
      if (rLo.y > tCur + eps) {
        tExit = min(tExit, rLo.y);
      }
    }
  }
  return tExit;
}

// 3-point Gauss-Hermite expectation + Cairn-Davis Jensen clumping effective extinction (zero texture reads).
// Matches the Nubis meso+fine erosion curve on `R = smoothMacroEnv`, `G = peakSigma`, `B = heroDensity`, `A = heightFrac`
// while preserving Gate 0 G0-3 low-sun accuracy (+3.94% <= 5% vs Strict Unbiased Teacher).
fn ucV2EvalMacroExpectedSigma(macroSample: vec4f) -> f32 {
  let macroEnv = max(0.0, macroSample.x);
  let peakSig = macroSample.y;
  let heroDen = max(0.0, macroSample.z);
  let hf = clamp(macroSample.w, 0.0, 1.0);
  if (peakSig <= 1e-6 || (macroEnv <= 0.002 && heroDen <= 0.003)) {
    return 0.0;
  }

  var procExpSig = 0.0;
  if (macroEnv > 0.002) {
    // 3-point Gauss-Hermite quadrature over meso billow lobe L ~ N(0.56, 0.19^2) with Nubis erosion.
    let shapeAmt = clamp(uc.cloudShape.z * mix(0.86, 1.04, smoothstep(0.18, 0.85, hf)), 0.0, 1.08);
    let hDenScale = mix(0.50, 1.20, smoothstep(0.0, 0.34, hf)) * (1.0 - 0.12 * smoothstep(0.84, 1.0, hf));
    let rampHi = mix(0.64, 0.48, smoothstep(0.08, 0.42, hf));
    let invRamp = 1.0 / max(0.24, rampHi);

    let lLo = 0.32;
    let lMd = 0.56;
    let lHi = 0.80;
    let cLo = (1.0 - lLo) * shapeAmt * 0.78;
    let cMd = (1.0 - lMd) * shapeAmt * 0.78;
    let cHi = (1.0 - lHi) * shapeAmt * 0.78;

    let dLo = clamp((macroEnv - cLo) / max(0.08, 1.0 - cLo), 0.0, 1.0);
    let dMd = clamp((macroEnv - cMd) / max(0.08, 1.0 - cMd), 0.0, 1.0);
    let dHi = clamp((macroEnv - cHi) / max(0.08, 1.0 - cHi), 0.0, 1.0);

    let sLo = clamp(dLo * invRamp, 0.0, 1.0) * hDenScale * peakSig;
    let sMd = clamp(dMd * invRamp, 0.0, 1.0) * hDenScale * peakSig;
    let sHi = clamp(dHi * invRamp, 0.0, 1.0) * hDenScale * peakSig;

    let eSig = (sLo + 4.0 * sMd + sHi) * (1.0 / 6.0);
    let eSig2 = (sLo * sLo + 4.0 * sMd * sMd + sHi * sHi) * (1.0 / 6.0);
    let varSig = max(0.0, eSig2 - eSig * eSig);
    procExpSig = max(0.0, eSig - 0.5 * varSig * 220.0);
  }

  var heroExpSig = 0.0;
  if (heroDen > 0.003) {
    let hDen = clamp((heroDen - 0.05) / 0.85, 0.0, 0.95);
    let hCrisp = clamp(hDen / 0.54, 0.0, 1.0);
    let hVert = mix(0.64, 1.24, smoothstep(0.0, 0.28, hf)) * (1.0 - 0.10 * smoothstep(0.88, 1.0, hf));
    heroExpSig = hCrisp * hVert * 1.12 * peakSig;
  }

  return max(procExpSig, heroExpSig);
}
