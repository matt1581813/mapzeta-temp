// Startup one-shot GPU Compute baker turning the 128x128x64 2x2 ellipsoidal SDF scaffold
// into a crisp 256x256x64 rgba8unorm Hero 3D Cloud Atlas (R = fluid density, G = 18-dir hemispherical AO).
//
// Combines the 4-stage cascaded Worley domain warp, dry-air entrainment clefts, downwind anvil ice fibres,
// and LCL condensation-level flat slicing inspired by lovisdotio/cloud-lab (engine/volume.glsl).

@group(0) @binding(0) var ucHeroScaffoldTex: texture_3d<f32>;
@group(0) @binding(1) var ucBakeCurlTex: texture_3d<f32>;
@group(0) @binding(2) var ucBakeShapeTex: texture_3d<f32>;
@group(0) @binding(3) var ucBakeRepeat: sampler;
@group(0) @binding(4) var ucBakeClamp: sampler;
@group(0) @binding(5) var ucHeroDensityOut: texture_storage_3d<rgba8unorm, write>;

@group(0) @binding(6) var ucHeroDensityIn: texture_3d<f32>;
@group(0) @binding(7) var ucHeroAtlasOut: texture_storage_3d<rgba8unorm, write>;

fn ucHeroCell(a: vec4f) -> f32 {
  return dot(a.gba, vec3f(0.64, 0.265, 0.095)) - 0.485;
}

fn ucSampleTileScaffold(loc: vec3f, tCol: f32, tRow: f32) -> f32 {
  let padXY = 1.5 / 64.0;
  let padZ = 0.5 / 64.0;
  let u = (tCol + clamp(loc.x, padXY, 1.0 - padXY)) * 0.5;
  let v = (tRow + clamp(loc.y, padXY, 1.0 - padXY)) * 0.5;
  let w = clamp(loc.z, padZ, 1.0 - padZ);
  let raw = textureSampleLevel(ucHeroScaffoldTex, ucBakeClamp, vec3f(u, v, w), 0.0).r;
  return (raw - 0.5) * 1.68;
}

@compute @workgroup_size(4, 4, 4)
fn ucHeroBakeDensityMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = vec3u(256u, 256u, 64u);
  if (any(gid >= dims)) {
    return;
  }
  let tColU = gid.x >> 7u;
  let tRowU = gid.y >> 7u;
  let tIdx = tRowU * 2u + tColU;
  let tCol = f32(tColU);
  let tRow = f32(tRowU);
  let loc = (vec3f(f32(gid.x & 127u), f32(gid.y & 127u), f32(gid.z)) + vec3f(0.5)) / vec3f(128.0, 128.0, 64.0);

  // Smooth zero-margin envelope near tile edges so bilinear atlas lookup never clips against hard box walls.
  let edgeX = smoothstep(0.015, 0.085, loc.x) * smoothstep(0.015, 0.085, 1.0 - loc.x);
  let edgeY = smoothstep(0.015, 0.085, loc.y) * smoothstep(0.015, 0.085, 1.0 - loc.y);
  let edgeTop = smoothstep(0.015, 0.08, 1.0 - loc.z);
  let edgeBot = smoothstep(0.015, 0.06, loc.z);
  let boxMask = edgeX * edgeY * edgeTop * edgeBot;
  if (boxMask <= 0.001) {
    textureStore(ucHeroDensityOut, vec3i(gid), vec4f(0.0, 1.0, 0.0, 1.0));
    return;
  }

  let baseSdf = ucSampleTileScaffold(loc, tCol, tRow);
  if (baseSdf < -0.66) {
    textureStore(ucHeroDensityOut, vec3i(gid), vec4f(0.0, 1.0, 0.0, 1.0));
    return;
  }

  // Per-tile decorrelated noise phase and physical aspect ratio.
  let tileSeed = vec3f(f32(tIdx) * 0.293, f32(tIdx) * 0.471 + 0.13, f32(tIdx) * 0.197 + 0.31);
  let aspect = select(vec3f(1.0, 1.0, 0.62), vec3f(1.18, 0.96, 0.72), tIdx == 2u);
  let p = (loc - vec3f(0.5, 0.5, 0.15)) * aspect;

  // Restored 3-stage cascaded domain warp strictly band-limited for 128x128x64:
  // carves crisp multi-scale cauliflower lobes & ridges without exceeding voxel Nyquist.
  let m = textureSampleLevel(ucBakeCurlTex, ucBakeRepeat, p * 0.90 + tileSeed, 0.2);
  let a = textureSampleLevel(ucBakeCurlTex, ucBakeRepeat, p * 1.95 + (m.brg - vec3f(0.5)) * 0.088 + tileSeed * 1.7, 0.1);
  let b = textureSampleLevel(ucBakeCurlTex, ucBakeRepeat, p * 3.85 + (a.rab - vec3f(0.5)) * 0.060 + tileSeed * 2.3, 0.0);
  let cShape = textureSampleLevel(ucBakeShapeTex, ucBakeRepeat, p * 5.20 + (b.rga - vec3f(0.5)) * 0.045, 0.15).r;
  let cVal = (cShape - 0.62) * 1.50;

  // Domain-warped macro SDF lookup (keeps bottom LCL calmer while upper cauliflower crowns roll boldly).
  let crownWarp = mix(0.42, 1.0, smoothstep(0.08, 0.42, loc.z));
  let warpOffset = ((a.rbg - vec3f(0.5)) * 0.078 + (m.gbr - vec3f(0.5)) * 0.048) * crownWarp * vec3f(1.0, 1.0, 0.80);
  var d = ucSampleTileScaffold(loc + warpOffset, tCol, tRow);

  // Downwind fibrous ice-crystal streaming + crisp billowing dome across Cumulonimbus anvil (Tile 2).
  if (tIdx == 2u && loc.z > 0.56) {
    let anvilW = smoothstep(0.56, 0.74, loc.z);
    let ice = textureSampleLevel(
      ucBakeCurlTex,
      ucBakeRepeat,
      p * vec3f(0.55, 2.20, 3.60) + (a.grb - vec3f(0.5)) * 0.075 + tileSeed,
      0.05
    );
    let streak = textureSampleLevel(
      ucBakeShapeTex,
      ucBakeRepeat,
      p * vec3f(1.40, 4.40, 5.20) + (b.rgb - vec3f(0.5)) * 0.055,
      0.05
    ).r;
    d += anvilW * (0.42 * (ice.r - 0.5) + 0.34 * ucHeroCell(ice) + 0.22 * (streak - 0.56) + 0.06);
  }

  let erosion = select(1.24, 1.12, tIdx == 2u);
  d += 0.38 * (m.r - 0.5) + 0.46 * ucHeroCell(a) + 0.20 * (a.r - 0.5);
  d += erosion * (0.36 * ucHeroCell(b) + 0.17 * cVal + 0.16 * (b.r - 0.5) - 0.022);

  // Lateral dry-air entrainment valleys on convective flanks: carves dramatic vertical clefts without through-holes.
  if (tIdx != 2u) {
    let flankMask = (1.0 - smoothstep(0.06, 0.46, d)) * smoothstep(0.20, 0.44, loc.z) * (1.0 - smoothstep(0.78, 0.94, loc.z));
    let fold = smoothstep(0.46, 0.84, (1.0 - a.r) * 0.54 + (1.0 - b.g) * 0.46);
    d -= flankMask * fold * select(0.24, 0.20, tIdx == 0u);
  }

  // Flat LCL condensation-level underside slicing with crisp billow relief.
  let lclPlane = (loc.z - 0.075) * 4.8 + 0.14 * (m.g - 0.5) + 0.10 * ucHeroCell(b);
  d = min(d, lclPlane);

  // Soft-crowned dimensional envelope strictly capped at 0.94 (matching shallow dimProfile <= 0.96)
  // so real-time multi-scale cauliflower sculpting (mzRemap) carves deep 3D turrets & crevices instead of clamping at 1.0.
  let density = smoothstep(-0.03, 0.34, d) * 0.94 * boxMask;
  textureStore(ucHeroDensityOut, vec3i(gid), vec4f(density, 0.0, 0.0, 1.0));
}

@compute @workgroup_size(4, 4, 4)
fn ucHeroBakeAoMain(@builtin(global_invocation_id) gid: vec3u) {
  let dims = vec3u(256u, 256u, 64u);
  if (any(gid >= dims)) {
    return;
  }
  let tColU = gid.x >> 7u;
  let tRowU = gid.y >> 7u;
  let tCol = f32(tColU);
  let tRow = f32(tRowU);
  let loc = (vec3f(f32(gid.x & 127u), f32(gid.y & 127u), f32(gid.z)) + vec3f(0.5)) / vec3f(128.0, 128.0, 64.0);
  let centerUv = vec3f((tCol + loc.x) * 0.5, (tRow + loc.y) * 0.5, loc.z);
  let density = textureSampleLevel(ucHeroDensityIn, ucBakeClamp, centerUv, 0.0).r;
  if (density <= 0.002) {
    textureStore(ucHeroAtlasOut, vec3i(gid), vec4f(0.0, 1.0, 0.0, 1.0));
    return;
  }

  // 18-direction golden-spiral hemispherical ambient occlusion integral strictly clamped within the active tile.
  let padXY = 0.5 / 128.0;
  let padZ = 0.5 / 64.0;
  let minU = tCol * 0.5 + padXY;
  let maxU = (tCol + 1.0) * 0.5 - padXY;
  let minV = tRow * 0.5 + padXY;
  let maxV = (tRow + 1.0) * 0.5 - padXY;

  var visSum = 0.0;
  for (var dIdx = 0u; dIdx < 18u; dIdx++) {
    let fi = f32(dIdx);
    // Cover z in [-0.22, +0.96] biased upward toward open sky hemisphere while capturing lateral canyon shadows.
    let dz = -0.22 + (fi + 0.5) / 18.0 * 1.18;
    let rHoriz = sqrt(max(0.0, 1.0 - dz * dz));
    let phi = fi * 2.39996323;
    let dir = vec3f(cos(phi) * rHoriz, sin(phi) * rHoriz, dz);
    let stepScale = vec3f(0.5 / 128.0, 0.5 / 128.0, 1.0 / 64.0);
    var occ = 0.0;
    for (var s = 0u; s < 4u; s++) {
      let distVox = select(select(select(2.5, 6.0, s == 1u), 12.0, s == 2u), 21.0, s == 3u);
      let weight = select(select(select(0.20, 0.28, s == 1u), 0.36, s == 2u), 0.42, s == 3u);
      let q = centerUv + dir * (distVox * stepScale);
      if (q.x <= minU || q.x >= maxU || q.y <= minV || q.y >= maxV || q.z <= padZ || q.z >= 1.0 - padZ) {
        break;
      }
      occ += textureSampleLevel(ucHeroDensityIn, ucBakeClamp, q, 0.0).r * weight;
    }
    visSum += exp(-occ * 1.85);
  }
  let rawAo = visSum * (1.0 / 18.0);
  let ao = clamp(rawAo * mix(0.72, 1.0, smoothstep(0.06, 0.52, loc.z)), 0.10, 1.0);
  textureStore(ucHeroAtlasOut, vec3i(gid), vec4f(density, ao, 0.0, 1.0));
}
