// MapZeta frozen SceneWindHub read-only GPU sampling library (WebGPU 1.0 Core, 288B ABI).
// - Zero Storage Buffers (preserves 6/8 storage buffer headroom on FeatureTransform S3 & GpuShatterPass).
// - Strictly 4 bindings on @group(1): 288B UBO + filtering sampler + dual homogeneous published RGBA16F 3D textures (V0/V1).
// - 100% textureSampleLevel(..., 0.0) & textureLoad(..., 0) so identical code compiles in Compute, Vertex, and Fragment stages.
// - Supports:
//     (1) Analytical / Off fallback (parent wind + ABL shear + divergence-free trig curl gust)
//     (2) urban-2d mode: 256x256x1 RGBA16F (RG = premultiplied ENU wind, B = building height H m via point load, A = ref fluidWeight)
//     (3) disaster-clipmap-3d mode: 64x64x128 Z-Atlas (L0 64x64x80 [z 0..79] + L1 64x64x48 [z 80..127]),
//         side+top-only feathering (0m ground feather), finest-layer solid precedence.

const MZ_WIND_FLAG_ACTIVE_VOLUME: u32 = 1u;
const MZ_WIND_FLAG_ANALYTICAL_GUST: u32 = 2u;
const MZ_WIND_FLAG_LOCAL_VORTEX: u32 = 4u;
const MZ_WIND_FLAG_DEGRADED: u32 = 8u;
const MZ_WIND_FLAG_MODE_URBAN_2D: u32 = 16u;
const MZ_WIND_FLAG_MODE_CLIPMAP_3D: u32 = 32u;

struct SceneWindFrame {
  // 0x00: xyz = Hub anchor ECEF high (m), w = ground offset along anchor Up (m)
  anchorHigh: vec4f,
  // 0x10: xyz = Hub anchor ECEF low (m), w = reference sea-level air density (kg/m^3)
  anchorLow: vec4f,
  // 0x20: xyz = Rodrigues parallel-transport unit East in ECEF, w = gust amplitude (m/s)
  east: vec4f,
  // 0x30: xyz = Rodrigues parallel-transport unit North in ECEF, w = gust inverse wavelength (1/m)
  north: vec4f,
  // 0x40: xyz = WGS84 geodetic unit Up in ECEF, w = ABL power-law alpha
  up: vec4f,
  // 0x50: xyz = outer (L1 / urban-2d) min corner in Hub ENU (m), w = reference outer cell size h (m)
  gridMinCell: vec4f,
  // 0x60: xyz = outer inverse physical extent (1/Lx, 1/Ly, 1/Lz), w = local air density (kg/m^3)
  gridInvExtentDensity: vec4f,
  // 0x70: x = t0 (s), y = t1 (s), z = displayTime (s), w = temporal interpolation alpha [0..1]
  sampleTime: vec4f,
  // 0x80: x = flags, y = sourceMask, z = activeGeneration, w = topologyGeneration
  windMeta: vec4u,
  // 0x90: xyz = (consumerOriginEcef64 - hubAnchorEcef64) computed in CPU Float64 (m), w = reference height (m)
  sourceOriginDelta: vec4f,
  // 0xA0: xyz = consumer local X axis expressed in ECEF, w = horizontal feather width (m)
  sourceAxisX: vec4f,
  // 0xB0: xyz = consumer local Y axis expressed in ECEF, w = top feather width (m)
  sourceAxisY: vec4f,
  // 0xC0: xyz = consumer local Z axis expressed in ECEF, w = atlas total Z depth (e.g. 128.0 or 1.0)
  sourceAxisZ: vec4f,
  // 0xD0: xyz = published t0 parent reference wind in ECEF (m/s), w = parent speed (m/s)
  parentWind0: vec4f,
  // 0xE0: xyz = published t1 parent reference wind in ECEF (m/s), w = parent speed (m/s)
  parentWind1: vec4f,
  // 0xF0: x = groundAltM, y = refHeightM, z = ablAlpha, w = boundaryLayerTopM
  profile: vec4f,
  // 0x100: xyz = inner L0 min corner in Hub ENU (m), w = modeBlend [0..1]
  innerMinBlend: vec4f,
  // 0x110: xyz = inner L0 inverse extent (1/Lx0, 1/Ly0, 1/Lz0), w = atlas L0 Z split count (e.g. 80.0)
  innerInvExtentNz: vec4f,
}

struct WindPosition {
  relEcefM: vec3f,
}

struct SceneWindSample {
  velocityEcefMps: vec3f,
  fluidWeight: f32,
  sourceMask: u32,
  flags: u32,
  generation: u32,
  reserved: u32,
}

@group(1) @binding(0) var<uniform> mzWind: SceneWindFrame;
@group(1) @binding(1) var mzWindSampler: sampler;
@group(1) @binding(2) var mzWindTex0: texture_3d<f32>;
@group(1) @binding(3) var mzWindTex1: texture_3d<f32>;

fn mzWindFromSourceLocal(posLocalM: vec3f) -> WindPosition {
  let rotEcef =
    mzWind.sourceAxisX.xyz * posLocalM.x +
    mzWind.sourceAxisY.xyz * posLocalM.y +
    mzWind.sourceAxisZ.xyz * posLocalM.z;
  return WindPosition(mzWind.sourceOriginDelta.xyz + rotEcef);
}

fn mzWindFromCameraRelative(posRelCameraM: vec3f) -> WindPosition {
  return WindPosition(mzWind.sourceOriginDelta.xyz + posRelCameraM);
}

fn mzWindFromEcefHighLow(posHigh: vec3f, posLow: vec3f) -> WindPosition {
  return WindPosition((posHigh - mzWind.anchorHigh.xyz) + (posLow - mzWind.anchorLow.xyz));
}

// Zero-texture analytical divergence-free trigonometric curl gust (div(u') == 0 identically).
fn mzWindAnalyticalCurlGustEnu(posEnu: vec3f, tSec: f32, amp: f32, invLambda: f32) -> vec3f {
  if (amp <= 1e-4 || invLambda <= 1e-6) {
    return vec3f(0.0);
  }
  let k = 6.2831853 * invLambda;
  let p = posEnu * k;
  let ph = tSec * 1.35;
  let gx = cos(p.y + ph) - cos(p.z + 0.7 * ph);
  let gy = cos(p.z + 0.7 * ph) - cos(p.x - 0.9 * ph);
  let gz = cos(p.x - 0.9 * ph) - cos(p.y + ph);
  return vec3f(gx, gy, gz * 0.45) * (amp * 0.58);
}

fn mzWindAddGustEcef(velEcef: vec3f, relEnu: vec3f) -> vec3f {
  if ((mzWind.windMeta.x & MZ_WIND_FLAG_ANALYTICAL_GUST) == 0u) {
    return velEcef;
  }
  let gustEnu = mzWindAnalyticalCurlGustEnu(relEnu, mzWind.sampleTime.z, mzWind.east.w, mzWind.north.w);
  return velEcef +
    mzWind.east.xyz * gustEnu.x +
    mzWind.north.xyz * gustEnu.y +
    mzWind.up.xyz * gustEnu.z;
}

fn mzWindAblScale(agl: f32) -> f32 {
  let refH = max(1.0, mzWind.profile.y);
  let blTop = max(refH, mzWind.profile.w);
  return pow(min(max(1.0, agl), blTop) / refH, clamp(mzWind.profile.z, 0.0, 0.6));
}

fn mzWindEvalParentNoGust(relEnu: vec3f, alpha: f32) -> vec3f {
  let baseVel = mix(mzWind.parentWind0.xyz, mzWind.parentWind1.xyz, alpha);
  let agl = relEnu.z - mzWind.profile.x;
  return baseVel * mzWindAblScale(agl);
}

fn mzWindEvalParentFallback(relEnu: vec3f, alpha: f32) -> vec3f {
  return mzWindAddGustEcef(mzWindEvalParentNoGust(relEnu, alpha), relEnu);
}

// Compute physical side+top-only feather weight in [0, 1]; ground (z == 0) NEVER feathers (0m bottom feather).
fn mzWindSideTopFeather(q: vec3f, extentM: vec3f, horizFeatherM: f32, topFeatherM: f32) -> f32 {
  let dx = min(q.x, 1.0 - q.x) * extentM.x;
  let dy = min(q.y, 1.0 - q.y) * extentM.y;
  let dTop = (1.0 - q.z) * extentM.z;
  let fx = select(1.0, dx / horizFeatherM, horizFeatherM > 1e-3);
  let fy = select(1.0, dy / horizFeatherM, horizFeatherM > 1e-3);
  let fz = select(1.0, dTop / topFeatherM, topFeatherM > 1e-3);
  return smoothstep(0.0, 1.0, min(min(fx, fy), fz));
}

fn mzWindSideOnlyFeather(uv: vec2f, extentXY: vec2f, horizFeatherM: f32) -> f32 {
  let dx = min(uv.x, 1.0 - uv.x) * extentXY.x;
  let dy = min(uv.y, 1.0 - uv.y) * extentXY.y;
  let fx = select(1.0, dx / horizFeatherM, horizFeatherM > 1e-3);
  let fy = select(1.0, dy / horizFeatherM, horizFeatherM > 1e-3);
  return smoothstep(0.0, 1.0, min(fx, fy));
}

fn mzSampleUrban2D(relEnu: vec3f, alpha: f32) -> SceneWindSample {
  let q = (relEnu - mzWind.gridMinCell.xyz) * mzWind.gridInvExtentDensity.xyz;
  let insideXY = q.x >= 0.0 && q.x <= 1.0 && q.y >= 0.0 && q.y <= 1.0;
  if (!insideXY) {
    let parentVel = mzWindEvalParentFallback(relEnu, alpha);
    return SceneWindSample(parentVel, 1.0, mzWind.windMeta.y, mzWind.windMeta.x, mzWind.windMeta.z, 0u);
  }

  let agl = relEnu.z - mzWind.profile.x;
  let texDim = textureDimensions(mzWindTex1, 0);
  let ix = clamp(i32(floor(q.x * f32(texDim.x))), 0, i32(texDim.x) - 1);
  let iy = clamp(i32(floor(q.y * f32(texDim.y))), 0, i32(texDim.y) - 1);
  // Point-load building height H (m) and geometric solid mask from cell center (zero bilinear ramp artifact).
  let cellRef = textureLoad(mzWindTex1, vec3i(ix, iy, 0), 0);
  let bldgH = cellRef.b;
  let refFw = cellRef.a;

  if (refFw < 0.5) {
    if (agl < bldgH) {
      // Strictly inside solid building prism.
      return SceneWindSample(vec3f(0.0), 0.0, mzWind.windMeta.y, mzWind.windMeta.x, mzWind.windMeta.z, 0u);
    }
    // Above a shorter building's roof (e.g. 15m podium sampled at 20m): restore open-air parent wind + gust.
    let roofVel = mzWindEvalParentFallback(relEnu, alpha);
    return SceneWindSample(roofVel, 1.0, mzWind.windMeta.y, mzWind.windMeta.x, mzWind.windMeta.z, 0u);
  }

  // Open street canyon: bilinearly sample 2D horizontal ENU velocity from homogeneous V0/V1.
  let uvw2d = vec3f(q.x, q.y, 0.5);
  let s0 = textureSampleLevel(mzWindTex0, mzWindSampler, uvw2d, 0.0);
  let s1 = textureSampleLevel(mzWindTex1, mzWindSampler, uvw2d, 0.0);
  let s = mix(s0, s1, alpha);
  let fw = clamp(s.a, 0.0, 1.0);
  let u2Enu = select(vec2f(0.0), s.rg / max(fw, 1e-4), fw > 1e-3);
  let u2Ecef = mzWind.east.xyz * u2Enu.x + mzWind.north.xyz * u2Enu.y;

  let parentAtRef = mix(mzWind.parentWind0.xyz, mzWind.parentWind1.xyz, alpha);
  let parentAtZ = mzWindEvalParentNoGust(relEnu, alpha);
  let heightDecay = 1.0 - smoothstep(10.0, 30.0, max(0.0, agl));
  let ablScale = mzWindAblScale(agl);
  let localVel = parentAtZ + (heightDecay * ablScale) * (u2Ecef - parentAtRef);

  let extentXY = vec2f(
    1.0 / max(mzWind.gridInvExtentDensity.x, 1e-6),
    1.0 / max(mzWind.gridInvExtentDensity.y, 1e-6)
  );
  let wSide = mzWindSideOnlyFeather(q.xy, extentXY, mzWind.sourceAxisX.w) * clamp(mzWind.innerMinBlend.w, 0.0, 1.0);
  let blended = mix(parentAtZ, localVel, wSide);
  let finalVel = mzWindAddGustEcef(blended, relEnu);
  return SceneWindSample(finalVel, 1.0, mzWind.windMeta.y, mzWind.windMeta.x, mzWind.windMeta.z, 0u);
}

fn mzSampleAtlasSlice(q: vec3f, zOffset: f32, zCount: f32, zTotal: f32, alpha: f32) -> vec4f {
  let zAtlas = (zOffset + clamp(q.z * zCount, 0.5, zCount - 0.5)) / max(zTotal, 1.0);
  let uvw = vec3f(clamp(q.x, 0.0, 1.0), clamp(q.y, 0.0, 1.0), zAtlas);
  let s0 = textureSampleLevel(mzWindTex0, mzWindSampler, uvw, 0.0);
  let s1 = textureSampleLevel(mzWindTex1, mzWindSampler, uvw, 0.0);
  return mix(s0, s1, alpha);
}

fn mzSampleClipmap3D(relEnu: vec3f, alpha: f32) -> SceneWindSample {
  let q1 = (relEnu - mzWind.gridMinCell.xyz) * mzWind.gridInvExtentDensity.xyz;
  let inL1 = all(q1 >= vec3f(0.0)) && all(q1 <= vec3f(1.0));
  let parentVel = mzWindEvalParentFallback(relEnu, alpha);
  if (!inL1) {
    return SceneWindSample(parentVel, 1.0, mzWind.windMeta.y, mzWind.windMeta.x, mzWind.windMeta.z, 0u);
  }

  let zTotal = max(mzWind.sourceAxisZ.w, 2.0);
  let nz0 = clamp(mzWind.innerInvExtentNz.w, 1.0, zTotal - 1.0);
  let nz1 = max(1.0, zTotal - nz0);
  let horizFeatherM = mzWind.sourceAxisX.w;
  let topFeatherM = mzWind.sourceAxisY.w;
  let modeBlend = clamp(mzWind.innerMinBlend.w, 0.0, 1.0);

  let s1 = mzSampleAtlasSlice(q1, nz0, nz1, zTotal, alpha);
  let fw1 = clamp(s1.a, 0.0, 1.0);
  let v1 = select(vec3f(0.0), s1.rgb / max(fw1, 1e-4), fw1 > 1e-3);

  let q0 = (relEnu - mzWind.innerMinBlend.xyz) * mzWind.innerInvExtentNz.xyz;
  let inL0 = all(q0 >= vec3f(0.0)) && all(q0 <= vec3f(1.0));

  if (inL0) {
    let s0 = mzSampleAtlasSlice(q0, 0.0, nz0, zTotal, alpha);
    let fw0 = clamp(s0.a, 0.0, 1.0);
    // Finest layer (L0) owns geometric solid classification unconditionally.
    if (fw0 < 0.5) {
      return SceneWindSample(vec3f(0.0), fw0, mzWind.windMeta.y, mzWind.windMeta.x, mzWind.windMeta.z, 0u);
    }
    let v0 = s0.rgb / max(fw0, 1e-4);
    let extent0 = vec3f(
      1.0 / max(mzWind.innerInvExtentNz.x, 1e-6),
      1.0 / max(mzWind.innerInvExtentNz.y, 1e-6),
      1.0 / max(mzWind.innerInvExtentNz.z, 1e-6)
    );
    let w0 = mzWindSideTopFeather(q0, extent0, horizFeatherM, topFeatherM);
    // If L0 is air but coarse L1 cell was rasterized solid, trust L0 velocity and keep air classification!
    var cfdVel = v0;
    if (fw1 >= 0.5) {
      cfdVel = mix(v1, v0, w0);
    }
    let outVel = mix(parentVel, cfdVel, modeBlend);
    return SceneWindSample(outVel, fw0, mzWind.windMeta.y, mzWind.windMeta.x, mzWind.windMeta.z, 0u);
  }

  // Outer L1 only (outside L0)
  if (fw1 < 0.5) {
    return SceneWindSample(vec3f(0.0), fw1, mzWind.windMeta.y, mzWind.windMeta.x, mzWind.windMeta.z, 0u);
  }
  let extent1 = vec3f(
    1.0 / max(mzWind.gridInvExtentDensity.x, 1e-6),
    1.0 / max(mzWind.gridInvExtentDensity.y, 1e-6),
    1.0 / max(mzWind.gridInvExtentDensity.z, 1e-6)
  );
  let w1 = mzWindSideTopFeather(q1, extent1, horizFeatherM * 1.5, topFeatherM * 1.5) * modeBlend;
  let outVel = mix(parentVel, v1, w1);
  return SceneWindSample(outVel, fw1, mzWind.windMeta.y, mzWind.windMeta.x, mzWind.windMeta.z, 0u);
}

fn mzSampleSceneWind(position: WindPosition) -> SceneWindSample {
  let alpha = clamp(mzWind.sampleTime.w, 0.0, 1.0);
  let relEnu = vec3f(
    dot(position.relEcefM, mzWind.east.xyz),
    dot(position.relEcefM, mzWind.north.xyz),
    dot(position.relEcefM, mzWind.up.xyz)
  );
  let flags = mzWind.windMeta.x;
  if ((flags & MZ_WIND_FLAG_ACTIVE_VOLUME) == 0u) {
    let fallbackVel = mzWindEvalParentFallback(relEnu, alpha);
    return SceneWindSample(fallbackVel, 1.0, mzWind.windMeta.y, flags, mzWind.windMeta.z, 0u);
  }
  if ((flags & MZ_WIND_FLAG_MODE_URBAN_2D) != 0u) {
    return mzSampleUrban2D(relEnu, alpha);
  }
  if ((flags & MZ_WIND_FLAG_MODE_CLIPMAP_3D) != 0u) {
    return mzSampleClipmap3D(relEnu, alpha);
  }

  // Generic single-volume 3D fallback path
  let uvw = (relEnu - mzWind.gridMinCell.xyz) * mzWind.gridInvExtentDensity.xyz;
  let inside = all(uvw >= vec3f(0.0)) && all(uvw <= vec3f(1.0));
  if (!inside) {
    let fallbackVel = mzWindEvalParentFallback(relEnu, alpha);
    return SceneWindSample(fallbackVel, 1.0, mzWind.windMeta.y, flags, mzWind.windMeta.z, 0u);
  }
  let s0 = textureSampleLevel(mzWindTex0, mzWindSampler, uvw, 0.0);
  let s1 = textureSampleLevel(mzWindTex1, mzWindSampler, uvw, 0.0);
  let s = mix(s0, s1, alpha);
  let fw = clamp(s.a, 0.0, 1.0);
  let vel = select(vec3f(0.0), s.rgb / max(fw, 1e-4), fw > 1e-3);
  return SceneWindSample(vel, fw, mzWind.windMeta.y, flags, mzWind.windMeta.z, 0u);
}
