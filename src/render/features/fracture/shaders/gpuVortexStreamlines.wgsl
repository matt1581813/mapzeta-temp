// Pure-GPU 3D CFD vortex streamline ribbons feeding NativeGlassOit in a single drawIndirect call.
// Prepended with translateHighLowRelativeToEye.wgsl. Shares MassUniforms (240B) zero-copy.

struct StreamlineRenderFrame {
  relativeVP: mat4x4f,
  camHigh: vec4f,
  camLow: vec4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
  // xyz: basisEast, w: hdrScale
  basisEastHdr: vec4f,
  // xyz: basisNorth, w: simTimeSeconds
  basisNorthTime: vec4f,
  // xyz: basisUp, w: reserved
  basisUpPad: vec4f,
}

struct StreamlineMassUniforms {
  basisEast: vec4f,
  basisNorth: vec4f,
  basisUp: vec4f,
  targetSpec: vec4f,
  scopeVolume: vec4f,
  detachSpec: vec4f,
  vortexCore: vec4f,
  vortexGeom: vec4f,
  simControl: vec4f,
  metaSeed: vec4f,
  shatterSpec: vec4f,
  vortexShape: vec4f,
  streamlineSpec: vec4f,
  streamlineColor: vec4f,
  materialPhys: vec4f,
}

struct StreamlineGlassNode {
  next: u32,
  depth: f32,
  rg: u32,
  ba: u32,
}

@group(0) @binding(0) var<uniform> slFrame: StreamlineRenderFrame;
@group(0) @binding(1) var<uniform> slU: StreamlineMassUniforms;

@group(3) @binding(0) var<storage, read_write> slHeads: array<atomic<u32>>;
@group(3) @binding(1) var<storage, read_write> slNodes0: array<StreamlineGlassNode>;
@group(3) @binding(2) var<storage, read_write> slNodes1: array<StreamlineGlassNode>;
@group(3) @binding(3) var<storage, read_write> slCounters: array<atomic<u32>>;
@group(3) @binding(4) var slOpaqueDepth: texture_depth_2d;

struct StreamlineVertOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) ribbonUv: vec2f,
}

fn slHash(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn slHash01(v: u32) -> f32 {
  return f32(slHash(v) & 0xffffffu) / 16777215.0;
}

// Crisp saturated CFD speed color ramp (balanced so HDR tone mapping keeps reds scarlet & greens emerald without washing white).
fn slSpeedPalette(tIn: f32) -> vec3f {
  let t = clamp(tIn, 0.0, 1.0);
  let c0 = vec3f(0.04, 0.78, 0.58); // cool cyan-green (slow outer & ground inflow)
  let c1 = vec3f(0.22, 0.88, 0.24); // vivid emerald-lime green
  let c2 = vec3f(0.96, 0.82, 0.08); // rich golden yellow
  let c3 = vec3f(0.98, 0.34, 0.04); // intense fiery orange-red
  let c4 = vec3f(0.95, 0.07, 0.09); // deep scarlet eyewall peak
  if (t < 0.28) {
    return mix(c0, c1, t / 0.28);
  }
  if (t < 0.54) {
    return mix(c1, c2, (t - 0.28) / 0.26);
  }
  if (t < 0.78) {
    return mix(c2, c3, (t - 0.54) / 0.24);
  }
  return mix(c3, c4, (t - 0.78) / 0.22);
}

struct StreamlineSample {
  posEnu: vec3f,
  speedMps: f32,
  alphaMask: f32,
  strandScale: f32,
}

// Evaluate a single 3D streamline ribbon curve at normalized arc parameter s in [0, 1].
// Groups ribbons into 24 sleek aerodynamic filament bundles with crisp spacing so the tower
// and flying glass shards stay clearly visible inside the glowing speed-colored vortex.
fn slEvalPoint(inst: u32, s: f32, simTime: f32) -> StreamlineSample {
  let bundleId = inst % 24u;
  let strandInBundle = inst / 24u;
  let bSeed = (bundleId * 2654435761u) ^ 0x517cc1b7u;
  let sSeed = ((inst * 2246822519u) ^ (strandInBundle * 3266489917u)) ^ 0x9e3779b9u;

  let bRand0 = slHash01(bSeed);
  let bRand1 = slHash01(bSeed ^ 0x6c8e9cf5u);
  let bRand2 = slHash01(bSeed ^ 0x27d4eb2du);
  let sRand0 = slHash01(sSeed);
  let sRand1 = slHash01(sSeed ^ 0x85ebca6bu);
  let sRand2 = slHash01(sSeed ^ 0xc2b2ae35u);
  let sRand3 = slHash01(sSeed ^ 0x165667b1u);

  let elapsed = max(0.0, simTime - slU.metaSeed.y);
  let orbitTheta = 0.45 + elapsed * slU.vortexGeom.y;
  let orbitR = slU.vortexGeom.x;
  let funnelXY = slU.vortexShape.xy + vec2f(cos(orbitTheta) * orbitR, sin(orbitTheta) * orbitR);

  let groundZ = slU.basisNorth.w;
  let ceilH = max(slU.basisUp.w, 80.0);
  let funnelSpread = clamp(slU.vortexShape.z, 0.35, 3.0);
  let baseCoreR = clamp(slU.vortexShape.w, 16.0, 140.0);
  let swirlTurns = clamp(slU.streamlineSpec.w, 0.4, 2.5);
  let windSpeed = max(slU.streamlineColor.z, 40.0);

  // Coherent aerodynamic strata matching the conceptual CFD layout:
  // 0: ground inflow arcs (~16%), 1: tight scarlet/orange core eyewall (~25%),
  // 2: mid-level golden-amber climb (~29%), 3: wide outer flaring green dispersion plumes (~30%).
  let stratumRoll = f32(bundleId) / 24.0;
  let isGroundInflow = stratumRoll < 0.165;
  let isCoreWall = !isGroundInflow && stratumRoll < 0.42;
  let isMidSpiral = !isGroundInflow && !isCoreWall && stratumRoll < 0.71;

  let flowRate = (0.13 + 0.14 * bRand1 + 0.07 * sRand0) * clamp(windSpeed / 85.0, 0.65, 1.55);
  let phase = fract(elapsed * flowRate + bRand2 + sRand1 * 0.9);
  let arcSpan = select(
    select(0.26 + 0.15 * sRand2, 0.3 + 0.16 * sRand2, isMidSpiral),
    0.34 + 0.14 * sRand2,
    isGroundInflow
  );
  let uPath = clamp(phase * (1.0 + arcSpan) - arcSpan + s * arcSpan, 0.0, 1.0);
  let edgeFade = smoothstep(0.0, 0.14, s) * smoothstep(1.0, 0.65, s);
  let lifeFade = smoothstep(0.0, 0.08, uPath) * smoothstep(1.0, 0.85, uPath);

  var hNorm = 0.0;
  var rRaw = baseCoreR;
  var angularSpeedMult = 1.0;

  if (isGroundInflow) {
    // Low-altitude cyan/emerald inflow sweeping along the ground toward the tower base.
    hNorm = 0.008 + pow(uPath, 1.75) * (0.1 + 0.05 * bRand0) + (sRand3 - 0.5) * 0.015;
    let rStart = baseCoreR * (2.2 + 1.15 * funnelSpread + 0.7 * bRand1) + (sRand0 - 0.5) * 28.0;
    let rEnd = baseCoreR * (0.95 + 0.35 * bRand0);
    rRaw = mix(rStart, rEnd, pow(uPath, 0.75));
    angularSpeedMult = 0.65;
  } else if (isCoreWall) {
    // Tight scarlet/orange inner eyewall wrapping dramatically around the mid-lower to mid-upper tower.
    let hStart = 0.08 + 0.14 * bRand0 + (sRand3 - 0.5) * 0.04;
    let hEnd = 0.68 + 0.18 * bRand1 + (sRand2 - 0.5) * 0.04;
    hNorm = mix(hStart, hEnd, uPath);
    let flareCore = pow(clamp(hNorm, 0.0, 1.0), 1.4);
    let coreBandR = baseCoreR * (0.85 + 0.3 * bRand2) + flareCore * 42.0 * funnelSpread;
    rRaw = coreBandR + (sRand0 - 0.5) * 14.0;
    angularSpeedMult = 1.32;
  } else if (isMidSpiral) {
    // Golden-yellow to lime-green ascending main spiral wrapping outside the core and flaring upward.
    let hStart = 0.05 + 0.16 * bRand0 + (sRand3 - 0.5) * 0.05;
    let hEnd = 0.82 + 0.14 * bRand1;
    hNorm = mix(hStart, hEnd, uPath);
    let flareMid = pow(clamp(hNorm, 0.0, 1.0), 1.35);
    let midR = baseCoreR * (1.2 + 0.45 * bRand2) + flareMid * (92.0 + 36.0 * bRand1) * funnelSpread;
    rRaw = midR + (sRand0 - 0.5) * 24.0;
    angularSpeedMult = 1.02;
  } else {
    // Wide outer flaring emerald/cyan dispersion ribbons sweeping out 200-350m around the upper tower.
    let hStart = 0.16 + 0.28 * bRand0 + (sRand3 - 0.5) * 0.06;
    let hEnd = min(0.95, hStart + 0.4 + 0.24 * bRand1);
    hNorm = mix(hStart, hEnd, uPath);
    let flareOut = pow(clamp(hNorm, 0.0, 1.0), 1.25);
    let outerBaseR = baseCoreR * (1.65 + 0.65 * bRand2) + flareOut * (145.0 + 62.0 * bRand1) * funnelSpread;
    rRaw = outerBaseR + (sRand0 - 0.5) * 36.0;
    angularSpeedMult = 0.78;
  }

  hNorm = clamp(hNorm, 0.005, 0.98);
  let flareRef = pow(clamp(hNorm, 0.0, 1.0), 1.35);
  let coreRRef = baseCoreR + flareRef * 76.0 * funnelSpread;

  // Sweep elegant angled helical ribbons (distinct open gaps between filament bands).
  let baseAzimuth = (f32(bundleId) / 24.0) * 6.2831853 + (sRand1 - 0.5) * 0.28;
  let totalTwist = (1.55 + 0.65 * bRand1) * 6.2831853 * swirlTurns * angularSpeedMult;
  let swirlAngle = baseAzimuth + uPath * totalTwist + elapsed * (0.85 + 0.4 * angularSpeedMult);
  let waveR = 1.0 + 0.08 * sin(swirlAngle * 2.0 + bRand0 * 6.2831853);
  let waveZ = 0.022 * cos(swirlAngle * 1.5 + bRand2 * 6.2831853);

  let r = max(rRaw * waveR, slU.vortexGeom.w + 5.0);
  let posEnu = vec3f(
    funnelXY.x + cos(swirlAngle) * r,
    funnelXY.y + sin(swirlAngle) * r,
    groundZ + clamp(hNorm + waveZ, 0.005, 1.02) * ceilH
  );

  // Calibrated Rankine-funnel local flow speed (m/s):
  // Core eyewall (r <= ~coreRRef, mid height) peaks right at 0.94-1.05 * windSpeed (crimson/orange-red);
  // Mid spirals sit at ~0.58-0.78 * windSpeed (gold/amber); outer flare & ground inflow decay to ~0.18-0.52 * windSpeed (green/cyan).
  let coreTightR = baseCoreR * 1.05 + flareRef * 48.0 * funnelSpread;
  let rRatio = r / max(coreTightR, 12.0);
  let radialSpeedFactor = select(
    pow(1.0 / max(rRatio, 1.0), 0.92),
    0.72 + 0.28 * rRatio,
    rRatio < 1.0
  );
  // Mid-height core wind wall is fastest; near-ground friction & upper outflow flare decelerate naturally.
  let heightPeak = 0.64 + 0.4 * sin(clamp(hNorm * 1.15, 0.04, 0.94) * 3.14159265);
  let groundBrake = smoothstep(0.0, 0.14, hNorm);
  let localSpeed = windSpeed * clamp(
    0.16 + 0.92 * radialSpeedFactor * heightPeak * (0.48 + 0.52 * groundBrake),
    0.15,
    1.08
  );

  // Alternate fine delicate filaments with slightly bolder lead strands for crisp fibrous texture.
  let strandScale = 0.55 + 0.7 * pow(sRand2, 1.6);
  let radialAlpha = mix(0.95, 0.58, clamp((rRatio - 1.1) / 2.2, 0.0, 1.0));
  return StreamlineSample(posEnu, localSpeed, edgeFade * lifeFade * radialAlpha, strandScale);
}

@vertex
fn vsVortexStreamline(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) inst: u32
) -> StreamlineVertOut {
  var vertOut: StreamlineVertOut;
  let segCount = 44u;
  let segIdx = min(vid >> 1u, segCount);
  let sideSign = select(-1.0, 1.0, (vid & 1u) != 0u);
  let s = f32(segIdx) / f32(segCount);
  let ds = 1.0 / f32(segCount);

  let simTime = slFrame.basisNorthTime.w;
  let cur = slEvalPoint(inst, s, simTime);
  if (cur.alphaMask <= 0.005 || slU.simControl.w < 0.5 || slU.simControl.w >= 1.5) {
    vertOut.position = vec4f(2.0, 0.0, 0.0, 1.0);
    vertOut.color = vec4f(0.0);
    vertOut.ribbonUv = vec2f(0.0);
    return vertOut;
  }

  let prevS = max(0.0, s - ds);
  let nextS = min(1.0, s + ds);
  let pPrev = slEvalPoint(inst, prevS, simTime).posEnu;
  let pNext = slEvalPoint(inst, nextS, simTime).posEnu;

  let east = slFrame.basisEastHdr.xyz;
  let north = slFrame.basisNorthTime.xyz;
  let up = slFrame.basisUpPad.xyz;
  let worldOffset = east * cur.posEnu.x + north * cur.posEnu.y + up * cur.posEnu.z;
  let tangEnu = pNext - pPrev;
  let tangWorldRaw = east * tangEnu.x + north * tangEnu.y + up * tangEnu.z;
  let tLen = length(tangWorldRaw);
  let tangWorld = select(east, tangWorldRaw / tLen, tLen > 1e-5);

  let relOrigin = translateHighLowRelativeToEye(
    slFrame.anchorHigh.xyz,
    slFrame.anchorLow.xyz,
    slFrame.camHigh.xyz,
    slFrame.camLow.xyz
  );
  let relPos = relOrigin + worldOffset;
  let camDist = max(length(relPos), 1.0);
  let viewDir = -relPos / camDist;

  let sideRaw = cross(tangWorld, viewDir);
  let sideLen = length(sideRaw);
  let sideDir = select(up, sideRaw / sideLen, sideLen > 1e-5);

  // Crisp continuous filament width with pixel-safe distance floor so far outer green arcs never break into dotted pixels.
  let widthBase = clamp(slU.streamlineSpec.y, 0.2, 3.0);
  let widthTaper = (0.38 + 0.62 * sin(s * 3.14159265)) * (0.68 + 0.32 * s);
  let minDistWidth = camDist * 0.00088 * clamp(widthBase / 0.95, 0.55, 2.2);
  let halfWidth = max(widthBase * 0.62, minDistWidth) * widthTaper * cur.strandScale;

  let finalRel = relPos + sideDir * (sideSign * halfWidth);
  vertOut.position = slFrame.relativeVP * vec4f(finalRel, 1.0);

  let vMin = slU.streamlineColor.x;
  let vMax = max(slU.streamlineColor.y, vMin + 8.0);
  let speedT = clamp((cur.speedMps - vMin) / (vMax - vMin), 0.0, 1.0);
  let baseRgb = slSpeedPalette(speedT);
  let hdrScale = slFrame.basisEastHdr.w;
  // Keep HDR luminance crisp and deeply saturated (avoid >1.5x over-bright desaturation into pale yellow/white).
  let satGain = mix(0.95, 1.18, speedT);
  let opacity = clamp(slU.streamlineSpec.z, 0.05, 1.5);
  let finalAlpha = clamp(cur.alphaMask * opacity * mix(0.42, 0.74, speedT), 0.0, 0.72);

  vertOut.color = vec4f(baseRgb * (hdrScale * satGain), finalAlpha);
  vertOut.ribbonUv = vec2f(s, sideSign);
  return vertOut;
}

@fragment
fn fsVortexStreamline(
  @builtin(position) pixel: vec4f,
  @location(0) color: vec4f,
  @location(1) ribbonUv: vec2f
) -> @location(0) vec4f {
  // Smooth anti-aliased filament cross-section so curved ribbons stay continuous and silky.
  let v = clamp(ribbonUv.y, -1.0, 1.0);
  let edgeSoft = pow(max(0.0, 1.0 - v * v), 1.45);
  let alpha = color.a * edgeSoft;
  if (alpha < 0.015) {
    discard;
  }

  let xy = vec2u(pixel.xy);
  let dims = textureDimensions(slOpaqueDepth);
  if (
    xy.x >= dims.x ||
    xy.y >= dims.y ||
    pixel.z < textureLoad(slOpaqueDepth, vec2i(xy), 0)
  ) {
    discard;
  }

  let bank0Cap = arrayLength(&slNodes0);
  let bank1Len = arrayLength(&slNodes1);
  let totalCap = bank0Cap + select(0u, bank1Len, bank1Len > 1u);
  let slot = atomicAdd(&slCounters[0u], 1u);
  if (slot >= totalCap) {
    discard;
  }

  let coreFilament = 0.92 + 0.28 * pow(edgeSoft, 2.2) * (0.45 + 0.55 * ribbonUv.x);
  let safeRgb = clamp(color.rgb * coreFilament, vec3f(0.0), vec3f(65000.0));
  let safeAlpha = clamp(alpha, 0.0, 1.0);
  // Negative Reverse-Z depth bit marks flowing streamlines as dynamic translucent coverage (zero TAA ghosting, 0% static facade flicker).
  let storedDepth = -max(pixel.z, 1e-7);

  let tilesX8 = (dims.x + 7u) >> 3u;
  let headIdx = (((xy.y >> 2u) * tilesX8 + (xy.x >> 3u)) << 5u) | ((xy.y & 3u) << 3u) | (xy.x & 7u);
  let old = atomicExchange(&slHeads[headIdx], slot + 1u);
  let node = StreamlineGlassNode(
    old,
    storedDepth,
    pack2x16float(safeRgb.rg),
    pack2x16float(vec2f(safeRgb.b, safeAlpha))
  );
  if (slot < bank0Cap) {
    slNodes0[slot] = node;
  } else {
    slNodes1[slot - bank0Cap] = node;
  }
  return vec4f(0.0);
}
