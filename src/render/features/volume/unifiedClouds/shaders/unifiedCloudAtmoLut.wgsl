// Group-1 cloud/atmosphere texture bindings, blue-noise tap, and hardware-filtered
// standard atmosphere LUT lookups (exact half-texel inset).
// Requires: scatteringUtils.wgsl, atmosphereSourceIntegral.wgsl, unifiedCloudCommon.wgsl.

@group(1) @binding(0) var ucLocalWeatherArray: texture_2d_array<f32>;
@group(1) @binding(2) var ucShapeTex: texture_3d<f32>;
@group(1) @binding(3) var ucDetailTex: texture_3d<f32>;
@group(1) @binding(4) var ucCurlTex: texture_3d<f32>;
@group(1) @binding(5) var<storage, read> ucStbnBuf: array<u32>;
@group(1) @binding(6) var ucVdbAtlasTex: texture_3d<f32>;
@group(1) @binding(7) var ucTransmittanceTex: texture_2d<f32>;
@group(1) @binding(8) var ucAtmoSmallLutArray: texture_2d_array<f32>;
@group(1) @binding(10) var ucSkyViewTex: texture_2d<f32>;
@group(1) @binding(11) var ucAerialTex: texture_3d<f32>;
@group(1) @binding(12) var ucShellCloudArray: texture_2d_array<f32>;
@group(1) @binding(13) var ucGlobalCloudTex: texture_2d_array<f32>;

fn ucSampleWeather(uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(ucLocalWeatherArray, ucRepeatLinear, uv, 0i, lod);
}

// Slice 1 stores native 128^2 turbulence at mip 2 (512^2 array); adding +2.0 preserves exact legacy mip levels.
fn ucSampleTurbulence(uv: vec2f, lod: f32) -> vec4f {
  return textureSampleLevel(ucLocalWeatherArray, ucRepeatLinear, uv, 1i, lod + 2.0);
}

fn ucStbn(pixel: vec2i, sliceIdx: i32) -> f32 {
  let x = u32(pixel.x & 127);
  let y = u32(pixel.y & 127);
  let z = u32(sliceIdx & 63);
  let byteIdx = (z << 14u) | (y << 7u) | x;
  let word = ucStbnBuf[byteIdx >> 2u];
  let shift = (byteIdx & 3u) << 3u;
  return f32((word >> shift) & 255u) * (1.0 / 255.0);
}

fn ucAtmTopDistKm(hKm: f32, mu: f32) -> f32 {
  let rBot = uc.planet.x * 0.001;
  let rTop = uc.planet.y * 0.001;
  let r = rBot + hKm;
  let diff = rTop - r;
  return max(0.0, sqrt(max(0.0, r * r * mu * mu + diff * (rTop + r))) - r * mu);
}

fn ucSampleTransmittance(hKm: f32, mu: f32) -> vec3f {
  let rBot = uc.planet.x * 0.001;
  let rTop = uc.planet.y * 0.001;
  let h = max(0.0, hKm);
  let r = rBot + h;
  let horizon = -sqrt(max(0.0, h * (2.0 * rBot + h))) / r;
  // Physical solar-disk penumbra (~0.53 deg = 0.0093 rad) across the curved Earth limb so dusk
  // alpenglow rolls off smoothly across cloud towers instead of slicing a 1-metre guillotine line.
  let limbVis = smoothstep(horizon - 0.0038, horizon + 0.0055, mu);
  if (limbVis <= 0.0) {
    return vec3f(0.0);
  }
  let muSafe = max(mu, horizon + 0.0004);
  let bigH = sqrt((rTop - rBot) * (rTop + rBot));
  let rho = sqrt(max(0.0, h * (2.0 * rBot + h)));
  let d = ucAtmTopDistKm(h, muSafe);
  let dMin = rTop - r;
  let uv = vec2f((d - dMin) / max(rho + bigH - dMin, 1e-6), rho / bigH);
  let dims = vec2f(textureDimensions(ucTransmittanceTex));
  return textureSampleLevel(ucTransmittanceTex, ucClampLinear, mzHalfTexelUv2(uv, dims), 0.0).rgb * limbVis;
}

fn ucSampleMultiScatter(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (uc.planet.y - uc.planet.x) * 0.001;
  let uv = vec2f(
    (1.0 + sign(mu) * sqrt(abs(mu))) * 0.5,
    sqrt(max(0.0, hKm / max(1e-4, spanKm)))
  );
  let dims = vec2f(textureDimensions(ucAtmoSmallLutArray));
  return textureSampleLevel(ucAtmoSmallLutArray, ucClampLinear, mzHalfTexelUv2(uv, dims), 0i, 0.0).rgb;
}

fn ucSampleSkyIrradiance(hKm: f32, mu: f32) -> vec3f {
  let spanKm = (uc.planet.y - uc.planet.x) * 0.001;
  let uv = vec2f(
    mu * 0.5 + 0.5,
    sqrt(max(0.0, hKm / max(1e-4, spanKm)))
  );
  // Slice 1 stores the 32x16 sky-irradiance table in rows [0..15] of the 32x32 array slice (exact half-texel inset).
  let dims = vec2f(textureDimensions(ucAtmoSmallLutArray));
  let insetUv = vec2f(
    (0.5 + clamp(uv.x, 0.0, 1.0) * (dims.x - 1.0)) / dims.x,
    (0.5 + clamp(uv.y, 0.0, 1.0) * 15.0) / dims.y
  );
  return textureSampleLevel(ucAtmoSmallLutArray, ucClampLinear, insetUv, 1i, 0.0).rgb;
}

fn ucSampleSkyView(dir: vec3f) -> vec4f {
  let hKm = max(0.0, uc.cameraUp.w * 0.001);
  let rBot = uc.planet.x * 0.001;
  let r = rBot + hKm;
  let horizon = -sqrt(max(0.0, hKm * (2.0 * rBot + hKm))) / r;
  let mu = clamp(dot(dir, uc.cameraUp.xyz), -1.0, 1.0);
  let ex = dot(dir, uc.localEast.xyz);
  let ny = dot(dir, uc.localNorth.xyz);
  var phi = atan2(ny, ex);
  if (phi < 0.0) {
    phi += 2.0 * UC_PI;
  }
  let dims = vec2f(textureDimensions(ucSkyViewTex));
  let halfH = dims.y * 0.5;
  // Split-horizon mapping keeps sky texels [halfH..dims.y-1] and ground texels [0..halfH-1] strictly isolated,
  // preventing hardware bilinear filtering across the horizon discontinuity from bleeding a 1-px dark line into the sky.
  var vPx: f32;
  if (mu >= horizon) {
    let t = sqrt(clamp((mu - horizon) / max(1e-6, 1.0 - horizon), 0.0, 1.0));
    vPx = halfH + t * (dims.y - 1.0 - halfH) + 0.5;
  } else {
    let t = sqrt(clamp((horizon - mu) / max(1e-6, 1.0 + horizon), 0.0, 1.0));
    vPx = (halfH - 1.0) * (1.0 - t) + 0.5;
  }
  let uWrap = fract(phi / (2.0 * UC_PI));
  let vInset = clamp(vPx / dims.y, 0.5 / dims.y, 1.0 - 0.5 / dims.y);
  let tex = textureSampleLevel(ucSkyViewTex, ucRepeatLinear, vec2f(uWrap, vInset), 0.0);
  return vec4f(tex.rgb * uc.mieExtinction.w, tex.a);
}

// Sample standard 3D aerial perspective LUT; smoothly extend beyond apMaxDistKm analytically.
struct UcAirSegment {
  inScatter: vec3f,
  transmittance: vec3f,
};

fn ucAtmDensity(hKm: f32) -> vec3f {
  let spanKm = (uc.planet.y - uc.planet.x) * 0.001;
  if (hKm < -0.001 || hKm > spanKm) {
    return vec3f(0.0);
  }
  let h = max(0.0, hKm);
  let oz = max(0.0, min(
    (h - uc.ozoneProfile.x) / max(1e-4, uc.ozoneProfile.y - uc.ozoneProfile.x),
    (uc.ozoneProfile.z - h) / max(1e-4, uc.ozoneProfile.z - uc.ozoneProfile.y)
  ));
  return vec3f(
    exp(-h / (uc.planet.z * 0.001)),
    exp(-h / (uc.planet.w * 0.001)),
    oz
  );
}

fn ucAtmExtinction(d: vec3f) -> vec3f {
  return uc.rayleigh.rgb * d.x + uc.mieExtinction.rgb * d.y + uc.ozoneExtinction.rgb * d.z;
}

fn ucSampleAerialPerspective(screenUv: vec2f, dir: vec3f, distMetres: f32) -> UcAirSegment {
  let distKm = max(0.0, distMetres * 0.001);
  if (distKm <= 1e-4) {
    return UcAirSegment(vec3f(0.0), vec3f(1.0));
  }
  let maxKm = uc.mieScatter.w;
  let dims = vec3f(textureDimensions(ucAerialTex));
  let clampedKm = min(distKm, maxKm);
  let zNorm = sqrt(clamp(clampedKm / maxKm, 0.0, 1.0));
  let uvw = mzHalfTexelUv3(vec3f(clamp(screenUv, vec2f(0.0), vec2f(1.0)), zNorm), dims);
  let ap = textureSampleLevel(ucAerialTex, ucClampLinear, uvw, 0.0);
  var L = ap.rgb * uc.mieExtinction.w;
  // Recover spectral transmittance accurately with a 2-point Beer integral along [0, distKm].
  let h0 = uc.cameraUp.w * 0.001;
  let hMid = ucHeightAt(dir * (distMetres * 0.35)) * 0.001;
  let hEnd = ucHeightAt(dir * (distMetres * 0.85)) * 0.001;
  let extAvg = (ucAtmExtinction(ucAtmDensity(h0)) * 0.25 +
                ucAtmExtinction(ucAtmDensity(hMid)) * 0.45 +
                ucAtmExtinction(ucAtmDensity(hEnd)) * 0.30);
  let Tspec = exp(-extAvg * distKm);

  // Beyond apMaxDistKm (grazing horizon clouds at 90..260 km), add a 4-step continuation.
  if (distKm > maxKm) {
    let remKm = distKm - maxKm;
    let ds = remKm * 0.25;
    var Tseg = exp(-extAvg * maxKm);
    let cosSun = dot(dir, uc.sunDirLux.xyz);
    let rPhaseS = mzRayleighPhase(cosSun);
    let mPhaseS = mzCornetteShanksPhase(uc.rayleigh.w, cosSun);
    let hasSun = uc.sunDirLux.w > 0.0;
    let hasMoon = uc.moonDirLux.w > 0.0;
    let cosMoon = dot(dir, uc.moonDirLux.xyz);
    let rPhaseM = mzRayleighPhase(cosMoon);
    let mPhaseM = mzCornetteShanksPhase(uc.rayleigh.w, cosMoon);
    for (var s = 0u; s < 4u; s++) {
      let tk = maxKm + (f32(s) + 0.5) * ds;
      let rp = dir * (tk * 1000.0);
      let hk = ucHeightAt(rp) * 0.001;
      let up = ucUnitUpAt(rp);
      let den = ucAtmDensity(hk);
      let ext = ucAtmExtinction(den);
      let sigS = uc.rayleigh.rgb * den.x + uc.mieScatter.rgb * den.y;
      var src = vec3f(0.0);
      if (hasSun) {
        let muS = dot(up, uc.sunDirLux.xyz);
        let ph = uc.rayleigh.rgb * den.x * rPhaseS + uc.mieScatter.rgb * den.y * mPhaseS;
        let tS = ucSampleTransmittance(hk, muS);
        let msS = ucSampleMultiScatter(hk, muS);
        src += (ph * tS + sigS * msS) * uc.sunColor.rgb * uc.sunDirLux.w;
      }
      if (hasMoon) {
        let muM = dot(up, uc.moonDirLux.xyz);
        let ph = uc.rayleigh.rgb * den.x * rPhaseM + uc.mieScatter.rgb * den.y * mPhaseM;
        let tM = ucSampleTransmittance(hk, muM);
        let msM = ucSampleMultiScatter(hk, muM);
        src += (ph * tM + sigS * msM) * uc.moonColor.rgb * uc.moonDirLux.w;
      }
      L += Tseg * src * atm_sourceIntegral(ext, ds);
      Tseg *= exp(-ext * ds);
    }
    return UcAirSegment(L, Tseg);
  }
  return UcAirSegment(L, Tspec);
}
