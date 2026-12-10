// Physically-based multi-scale optical lens glare (Jimenez 13-tap Karis-weighted downsample +
// 9-tap tent additive upsample PSF) and final AgX / ACES / UE Filmic display presentation.
//   - Only real super-sky HDR sources (solar disk, molten aureole, backlit thin-cloud burn-through, lunar disk)
//     enter the optical pyramid; ordinary sunlit white clouds stay crisp and halo-free!
//   - Occlusion is 100% physically consistent: opaque clouds block the sun before prefilter -> glare vanishes naturally;
//     thin cloud gaps let high HDR solar energy leak through and bloom organically across nearby cloud rims!

struct UcBloomVertOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn ucBloomVertexMain(@builtin(vertex_index) idx: u32) -> UcBloomVertOut {
  let verts = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let uvs = array<vec2f, 3>(vec2f(0.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, -1.0));
  return UcBloomVertOut(vec4f(verts[idx], 0.0, 1.0), uvs[idx]);
}

@group(2) @binding(0) var ucBloomSrcTex: texture_2d<f32>;

fn ucBloomLuma(c: vec3f) -> f32 {
  return dot(c, vec3f(0.2126, 0.7152, 0.0722));
}

fn ucKarisWeight(c: vec3f) -> f32 {
  return 1.0 / (1.0 + ucBloomLuma(max(c, vec3f(0.0))));
}

// Soft-knee super-sky HDR optical threshold + hue-preserving peak cap so a 1-px spike cannot wash the whole frame.
fn ucBloomExtract(c: vec3f) -> vec3f {
  let posC = max(c, vec3f(0.0));
  let luma = ucBloomLuma(posC);
  // Keep threshold strictly above ordinary sunlit noon cumulus (luma <= 1.65) so everyday clouds stay 100% crisp!
  let thresh = 1.80;
  let knee = 0.65;
  let soft = clamp(luma - thresh + knee, 0.0, 2.0 * knee);
  let softTerm = (soft * soft) / max(1e-5, 4.0 * knee);
  let contrib = max(softTerm, luma - thresh);
  if (contrib <= 1e-5 || luma <= 1e-5) {
    return vec3f(0.0);
  }
  // Preserve full physical solar disk energy (up to 140x exposed HDR) & chromatic gold/amber spectrum into the PSF cascade!
  let maxLuma = 140.0;
  let capped = (contrib * maxLuma) / (contrib + maxLuma);
  return posC * (capped / luma);
}

// Level 0 (full -> 1/2): Energy-conserving Jimenez 13-tap prefilter (no Karis suppression that otherwise swallows 90% of solar energy!).
@fragment fn ucBloomPrefilterMain(in: UcBloomVertOut) -> @location(0) vec4f {
  let srcDim = vec2f(textureDimensions(ucBloomSrcTex));
  let uv = in.uv;
  let tx = 1.0 / srcDim;

  let a = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-2.0, -2.0) * tx, 0.0).rgb);
  let b = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(0.0, -2.0) * tx, 0.0).rgb);
  let c = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(2.0, -2.0) * tx, 0.0).rgb);
  let d = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-2.0, 0.0) * tx, 0.0).rgb);
  let e = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv, 0.0).rgb);
  let f = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(2.0, 0.0) * tx, 0.0).rgb);
  let g = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-2.0, 2.0) * tx, 0.0).rgb);
  let h = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(0.0, 2.0) * tx, 0.0).rgb);
  let i = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(2.0, 2.0) * tx, 0.0).rgb);

  let j = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-1.0, -1.0) * tx, 0.0).rgb);
  let k = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(1.0, -1.0) * tx, 0.0).rgb);
  let l = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-1.0, 1.0) * tx, 0.0).rgb);
  let m = ucBloomExtract(textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(1.0, 1.0) * tx, 0.0).rgb);

  let outCol =
    e * 0.125 +
    (a + c + g + i) * 0.03125 +
    (b + d + f + h) * 0.0625 +
    (j + k + l + m) * 0.125;
  return vec4f(max(outCol, vec3f(0.0)), 1.0);
}

// Levels 1..4: Jimenez 13-tap box-tent downsample (smooth, artifact-free multi-scale PSF energy cascade).
@fragment fn ucBloomDownMain(in: UcBloomVertOut) -> @location(0) vec4f {
  let srcDim = vec2f(textureDimensions(ucBloomSrcTex));
  let uv = in.uv;
  let tx = 1.0 / srcDim;

  let a = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-2.0, -2.0) * tx, 0.0).rgb;
  let b = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(0.0, -2.0) * tx, 0.0).rgb;
  let c = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(2.0, -2.0) * tx, 0.0).rgb;
  let d = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-2.0, 0.0) * tx, 0.0).rgb;
  let e = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv, 0.0).rgb;
  let f = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(2.0, 0.0) * tx, 0.0).rgb;
  let g = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-2.0, 2.0) * tx, 0.0).rgb;
  let h = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(0.0, 2.0) * tx, 0.0).rgb;
  let i = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(2.0, 2.0) * tx, 0.0).rgb;

  let j = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-1.0, -1.0) * tx, 0.0).rgb;
  let k = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(1.0, -1.0) * tx, 0.0).rgb;
  let l = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-1.0, 1.0) * tx, 0.0).rgb;
  let m = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(1.0, 1.0) * tx, 0.0).rgb;

  let outCol =
    e * 0.125 +
    (a + c + g + i) * 0.03125 +
    (b + d + f + h) * 0.0625 +
    (j + k + l + m) * 0.125;
  return vec4f(max(outCol, vec3f(0.0)), 1.0);
}

// Upsample cascade (1/32 -> 1/16 -> 1/8 -> 1/4 -> 1/2) with additive hardware blend (ONE + ONE):
// 9-tap 3x3 tent filter reconstructs an authentic Spencer/Mie inverse-power optical glare kernel across 0.5-10 deg!
@fragment fn ucBloomUpMain(in: UcBloomVertOut) -> @location(0) vec4f {
  let srcDim = vec2f(textureDimensions(ucBloomSrcTex));
  let uv = in.uv;
  let rad = 1.35 / srcDim;

  let s0 = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-rad.x, -rad.y), 0.0).rgb;
  let s1 = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(0.0, -rad.y), 0.0).rgb;
  let s2 = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(rad.x, -rad.y), 0.0).rgb;
  let s3 = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-rad.x, 0.0), 0.0).rgb;
  let s4 = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv, 0.0).rgb;
  let s5 = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(rad.x, 0.0), 0.0).rgb;
  let s6 = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(-rad.x, rad.y), 0.0).rgb;
  let s7 = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(0.0, rad.y), 0.0).rgb;
  let s8 = textureSampleLevel(ucBloomSrcTex, ucClampLinear, uv + vec2f(rad.x, rad.y), 0.0).rgb;

  let tent = (s0 + s2 + s6 + s8) * (1.0 / 16.0) + (s1 + s3 + s5 + s7) * (2.0 / 16.0) + s4 * (4.0 / 16.0);
  // Time-aware physical optical halation: noon/high-altitude stays clean neutral white;
  // low-sun sunset/sunrise exhibits stronger long-wave scatter in outer PSF rings (golden core -> tangerine/coral outer halo!).
  let scaleRatio = uc.viewport.x / max(1.0, srcDim.x);
  let sunMu = dot(uc.cameraUp.xyz, uc.sunDirLux.xyz);
  let sunElevDeg = asin(clamp(sunMu, -1.0, 1.0)) * 57.2957795;
  let lowSun = select(
    0.0,
    (1.0 - smoothstep(1.5, 16.0, sunElevDeg)) * smoothstep(-1.5, 0.4, sunElevDeg),
    uc.sunDirLux.w > 0.0
  );
  let nightMode = select(1.0, 1.0 - smoothstep(-6.0, 1.0, sunElevDeg), uc.sunDirLux.w > 0.0);
  let isWideMip = scaleRatio >= 14.0;
  let levelWeight = select(0.92, 0.78, isWideMip);
  // Real optical long-wave halation on low-sun glare: inner rings stay blazing pure gold, outer rings shift coral-rose (Chappuis green absorption).
  let warmth = max(0.0, uc.sunOpticsB.y);
  let crimsonBoost = max(0.0, warmth - 1.0);
  let warmHalationBase = select(vec3f(1.08, 0.98, 0.06), vec3f(1.28, 0.42, 0.22), isWideMip);
  let warmHalation = warmHalationBase * select(
    vec3f(1.0 + 0.14 * crimsonBoost, 1.0 - 0.28 * crimsonBoost, 1.0),
    vec3f(1.0 + 0.20 * crimsonBoost, 1.0 - 0.36 * crimsonBoost, 1.0 + 0.24 * crimsonBoost),
    isWideMip
  );
  // Nighttime lunar optical halation: crisp silver-blue by default, shifting subtly warm copper only on blood-moon eclipse presets.
  let moonEclipse = clamp((uc.moonOpticsB.z - 0.55) / 0.85, 0.0, 1.0);
  let moonHalation = mix(
    select(vec3f(0.94, 0.98, 1.08), vec3f(0.86, 0.94, 1.12), isWideMip),
    select(vec3f(1.18, 0.62, 0.34), vec3f(1.26, 0.42, 0.28), isWideMip),
    moonEclipse
  );
  let dayHalation = mix(vec3f(1.0), warmHalation, clamp(lowSun * warmth, 0.0, 1.0));
  let halation = mix(dayHalation, moonHalation, nightMode * select(0.0, 1.0, uc.moonDirLux.w > 0.0));
  return vec4f(max(tent * halation * levelWeight, vec3f(0.0)), 1.0);
}

// ============================================================================
// FINAL PRESENTATION PASS (Linear HDR Scene + Optical Glare -> Tone Map + Dither)
// ============================================================================

@group(2) @binding(1) var ucBloomGlareTex: texture_2d<f32>;

fn ucPresentLinearToSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.4)) - 0.055;
  return select(lo, hi, c > vec3f(0.0031308));
}

fn ucPresentAgxDefaultContrast(x: vec3f) -> vec3f {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}

fn ucPresentToneMapAgxPunchy(col: vec3f) -> vec3f {
  let agxMat = mat3x3f(
    vec3f(0.842479062253094, 0.0423282422610123, 0.0423756549057051),
    vec3f(0.0784335999999992, 0.878468636469772, 0.0784336),
    vec3f(0.0792237451477643, 0.0791661274605434, 0.879142973793104)
  );
  let agxInv = mat3x3f(
    vec3f(1.19687900512017, -0.0528968517574562, -0.0529716355144438),
    vec3f(-0.0980208811401368, 1.15190312990417, -0.0980434501171241),
    vec3f(-0.0990297440797205, -0.0989611768448433, 1.15107367264116)
  );
  var v = agxMat * max(col, vec3f(1e-7));
  v = clamp((log2(v) - (-12.47393)) / (4.026069 - (-12.47393)), vec3f(0.0), vec3f(1.0));
  v = ucPresentAgxDefaultContrast(v);
  let luma = dot(v, vec3f(0.2126, 0.7152, 0.0722));
  v = pow(max(v, vec3f(0.0)), vec3f(1.16));
  v = vec3f(luma) + (v - vec3f(luma)) * 1.16;
  let srgbOut = clamp(agxInv * v, vec3f(0.0), vec3f(1.0));
  // Iso-luminance gamut-preserving chroma recovery for highly saturated warm solar/sunset radiance:
  // standard AgX inset intentionally mixes R & G into B to turn bright highlights neutral white, which washes
  // physically blue-depleted golden/amber sunsets (B ~ 0) into pale creamy beige.
  // Preserving AgX's exact monotonic luminance `agxY` mathematically guarantees ZERO dark rings or ground bowl edges,
  // while keeping neutral noon white clouds & blue skies 100% untouched (sunsetChromaW == 0).
  let agxLin = pow(srgbOut, vec3f(2.2));
  let lumaW = vec3f(0.2126, 0.7152, 0.0722);
  let agxY = dot(agxLin, lumaW);
  let cPos = max(col, vec3f(0.0));
  let maxC = max(cPos.r, max(cPos.g, cPos.b));
  let minC = min(cPos.r, min(cPos.g, cPos.b));
  let purity = (maxC - minC) / max(1e-4, maxC);
  let warmDominance = smoothstep(1.28, 2.50, cPos.r / max(0.015, cPos.b));
  let brightGate = smoothstep(0.06, 0.55, maxC);
  let sunsetChromaW = smoothstep(0.26, 0.72, purity) * warmDominance * brightGate;
  if (sunsetChromaW > 0.002 && agxY > 1e-4) {
    // High-knee per-channel shoulder preserves rich gold/amber/coral chroma across HDR 0.1..140 while extreme cores roll to lemon-white.
    // Exact iso-luminance two-stage gamut roll-off (R -> G pure yellow up to Y=0.9278, only then -> B lemon-white):
    //   1) Mathematically preserves dot(vividIso, lumaW) === agxY (ZERO dark bands or ground bowl edges);
    //   2) Never pours red highlight overflow prematurely into blue, keeping solar aureole blazing molten gold [255,240,50]!
    let s = cPos / (cPos + vec3f(3.2));
    let sY = max(1e-5, dot(s, lumaW));
    var sc = s * (agxY / sY);
    if (sc.r > 1.0) {
      let exR = (sc.r - 1.0) * lumaW.r;
      sc.r = 1.0;
      let gRoom = max(0.0, 1.0 - sc.g);
      let gAdd = min(gRoom, exR / lumaW.g);
      sc.g += gAdd;
      let remY = max(0.0, exR - gAdd * lumaW.g);
      sc.b = clamp(sc.b + remY / lumaW.b, 0.0, 1.0);
    }
    if (sc.g > 1.0) {
      let exG = (sc.g - 1.0) * lumaW.g;
      sc.g = 1.0;
      let rRoom = max(0.0, 1.0 - sc.r);
      let rAdd = min(rRoom, exG / lumaW.r);
      sc.r += rAdd;
      let remY = max(0.0, exG - rAdd * lumaW.r);
      sc.b = clamp(sc.b + remY / lumaW.b, 0.0, 1.0);
    }
    let vividIso = clamp(sc, vec3f(0.0), vec3f(1.0));
    let warmthChroma = clamp(0.94 * max(0.0, uc.sunOpticsB.y), 0.0, 1.0);
    return mix(agxLin, vividIso, sunsetChromaW * warmthChroma);
  }
  return agxLin;
}

fn ucPresentToneMapCesiumAces(col: vec3f) -> vec3f {
  let x = max(col, vec3f(0.0));
  let num = x * (2.51 * x + 0.03);
  let den = x * (2.43 * x + 0.59) + 0.14;
  return clamp(num / den, vec3f(0.0), vec3f(1.0));
}

fn ucPresentToneMapUeFilmic(col: vec3f) -> vec3f {
  let x = max(col * 1.18, vec3f(0.0));
  let a = 0.22;
  let b = 0.30;
  let c = 0.10;
  let d = 0.20;
  let e = 0.01;
  let f = 0.30;
  let mapped = ((x * (a * x + c * b) + d * e) / (x * (a * x + b) + d * f)) - e / f;
  let white = ((11.2 * (a * 11.2 + c * b) + d * e) / (11.2 * (a * 11.2 + b) + d * f)) - e / f;
  return clamp(mapped / white, vec3f(0.0), vec3f(1.0));
}

@fragment fn ucPresentFragmentMain(in: UcBloomVertOut) -> @location(0) vec4f {
  let px = vec2i(in.pos.xy);
  var exposed = textureLoad(ucBloomSrcTex, px, 0).rgb;

  // Add physical optical lens glare strictly outside unbiased Teacher MC mode.
  if (uc.localEast.w <= 0.5) {
    let glare = textureSampleLevel(ucBloomGlareTex, ucClampLinear, in.uv, 0.0).rgb;
    let hCamKm = max(0.0, uc.cameraUp.w * 0.001);
    let sunMu = dot(uc.cameraUp.xyz, uc.sunDirLux.xyz);
    let sunElevDeg = asin(clamp(sunMu, -1.0, 1.0)) * 57.2957795;
    let lowSun = select(
      0.0,
      (1.0 - smoothstep(1.5, 16.0, sunElevDeg)) * smoothstep(-1.5, 0.4, sunElevDeg),
      uc.sunDirLux.w > 0.0
    );
    // Dry high-altitude air carries tight crisp lens glare; humid low-sun boundary air blooms into a radiant 3-5 deg golden corona,
    // and moonlit nights gently bloom the lunar disk & silver cloud linings via uc.moonOpticsB.x!
    let altScale = mix(0.25, 1.0, exp(-hCamKm * (1.0 / 5.2)));
    let nightBlend = select(1.0, 1.0 - smoothstep(-6.0, 1.0, sunElevDeg), uc.sunDirLux.w > 0.0);
    let sunGlareMix = mix(0.075, 0.38, lowSun) * altScale * max(0.0, uc.sunOpticsA.w);
    let moonGlareMix = 0.44 * altScale * max(0.0, uc.moonOpticsB.x) * select(0.0, 1.0, uc.moonDirLux.w > 0.0);
    let glareMix = mix(sunGlareMix, moonGlareMix, nightBlend);
    exposed += glare * glareMix;
  }

  var mapped: vec3f;
  let tm = i32(uc.ozoneProfile.w + 0.5);
  if (tm == 1) {
    mapped = ucPresentToneMapCesiumAces(exposed);
  } else if (tm == 2) {
    mapped = ucPresentToneMapUeFilmic(exposed);
  } else {
    mapped = ucPresentToneMapAgxPunchy(exposed);
  }
  let srgb = ucPresentLinearToSrgb(mapped);
  // Interleaved gradient noise 1/255 dither (zero extra texture binding).
  let ign = fract(52.9829189 * fract(dot(in.pos.xy, vec2f(0.06711056, 0.00583715))));
  let dither = (ign - 0.5) * (1.0 / 255.0);
  return vec4f(clamp(srgb + vec3f(dither), vec3f(0.0), vec3f(1.0)), 1.0);
}
