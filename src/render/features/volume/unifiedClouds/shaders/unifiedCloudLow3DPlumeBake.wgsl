@group(1) @binding(0) var<uniform> lc: Low3DParams;
@group(1) @binding(1) var ucLow3dEnvTex: texture_2d_array<f32>;
@group(1) @binding(2) var<storage, read_write> ucLow3dPlumeCounts: array<u32>;
@group(1) @binding(3) var<storage, read_write> ucLow3dPlumes: array<Low3DPlume>;

// Neyman-Scott parents are evaluated at their own weather coordinates.
// Sampling a tile-centre weather value here would make neighbouring tiles disagree.
fn lcCluster(amPos: vec2f, env: vec4f) -> f32 {
  let ang = radians(17.0);
  let cell = vec2i(floor(lcRot2(amPos, ang) / 10000.0));
  let wind = lc.windShear.xy;
  var sum = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let cid = cell + vec2i(x, y);
      let rnd = lcHashCell4(cid, lc.bakeMeta.z ^ 0xa361u);
      let center = lcRot2((vec2f(cid) + rnd.xy) * 10000.0, -ang);
      let delta = amPos - center;
      let d = vec2f(dot(delta, wind), dot(delta, vec2f(-wind.y, wind.x))) / vec2f(17500, 10500);
      let atten = max(0.0, 1.0 - dot(d, d));
      if (atten > 0.0 && rnd.z < lcWeather(center).x * 1.25) {
        sum += atten * atten * (2.0 + rnd.w);
      }
    }
  }
  return sum * smoothstep(0.0, 0.36, env.x) * (1.0 - env.w * 0.90);
}

@compute @workgroup_size(8, 8, 1)
fn ucLow3dPlumeBakeMain(@builtin(global_invocation_id) id: vec3u) {
  let lvl = lc.bakeCtrl.x;
  let tileIdx = lvl * 1024u + id.y * 32u + id.x;
  // Continuous macro generator (`fluid`) bypasses point-process plumes completely (0.0 ms!).
  if (lcMacroModel() != 0u) {
    ucLow3dPlumeCounts[tileIdx] = 0u;
    return;
  }
  let tileHalf = 4.0 * lcLevelGeom(lvl).y;
  let tile = lcLevelCenter(lvl).xy + (vec2f(id.xy) - 15.5) * (2.0 * tileHalf) + lc.airmassShift.xy;
  let diag = tileHalf * sqrt(2.0);
  let shear = lc.windShear.xy * lc.windShear.z;
  var ranks: array<f32, 16>;
  var count = 0u;
  let first = tileIdx * 16u;

  let voxelM = lcLevelGeom(lvl).y;
  let cinematic = clamp(lc.reserved.x, 0.0, 1.0);
  // Physical mode uses a steeper real cumulus size spectrum (alpha = 1.70) packed densely inside synoptic moist belts;
  // Cinematic mode uses a fuller spectrum (alpha = 1.44) fused onto sweeping continuous cloud banks!
  let qExp = mix(0.70, 0.44, cinematic);
  for (var cls = 0u; cls < 3u; cls++) {
    // Skip sub-voxel small plumes on coarse L2/L3 clipmaps so 16-slot tiles NEVER overflow/evict (0 straight seams!).
    if (cls == 0u && voxelM > 300.0) { continue; }
    let pitch = array(1520.0f, 2450.0f, 5400.0f)[cls];
    let ang = radians(array(0.0f, 31.0f, 58.0f)[cls]);
    // True grounded 3-class radius & aspect hierarchy (NEVER skinny cylindrical thumbs; wide heavy Congestus massifs!):
    let limits = array(vec2f(260, 820), vec2f(920, 2250), vec2f(1850, 3800))[cls];
    let aspect = array(vec2f(0.15, 0.27), vec2f(0.24, 0.42), vec2f(0.36, 0.56))[cls];
    let reach = diag + limits.y * (1.42 + 1.15 * aspect.y * abs(lc.windShear.z));
    let grid = lcRot2(tile, ang);
    let lo = vec2i(floor((grid - reach) / pitch));
    let hi = vec2i(floor((grid + reach) / pitch));

    for (var y = lo.y; y <= hi.y; y++) {
      for (var x = lo.x; x <= hi.x; x++) {
        let seed = lcSeed(vec2i(x, y), lc.bakeMeta.z ^ (0xb531u + cls));
        let rnd = lcHash4u(seed, 0u);
        let pos = lcRot2((vec2f(vec2i(x, y)) + rnd.xy) * pitch, -ang);
        let dist = length(pos - tile);
        let r = pow(mix(pow(limits.x, -qExp), pow(limits.y, -qExp), rnd.z), -1.0 / qExp);
        let shape = lcHash4u(seed, 1u);
        let rawH = 2.0 * r * mix(aspect.x, aspect.y, shape.x);
        if (dist > diag + 1.42 * r + abs(lc.windShear.z) * rawH) { continue; }

        let env = lcWeather(pos);
        // Strong synoptic wet-belt vs dry-corridor gating: dense shoulder-to-shoulder cloud clusters in moist belts,
        // clean open blue-sky straits in dry subsidence corridors!
        if (env.w > 0.56 || env.x < 0.22 || lc.anchorUp.w <= 0.0) { continue; }
        let wetBand = smoothstep(0.22, 0.62, env.x) * (1.0 - smoothstep(0.22, 0.56, env.w));
        let intensity = lcCluster(pos, env) * (0.45 + 0.95 * wetBand);
        let physPack = mix(1.32, 1.0, cinematic);
        let prob = array(
          min(0.76, lc.meteoB.x * wetBand * (0.18 + intensity * 0.95 * physPack)),
          min(0.84, lc.meteoB.y * wetBand * (0.22 + intensity * 1.25 * physPack)),
          min(0.74, lc.meteoB.z * wetBand * smoothstep(0.20, 0.95, intensity * physPack))
        )[cls];
        if (rnd.w >= prob) { continue; }

        // Weather controls occurrence. Inversion depth cleanly caps height to physical low-cloud thickness.
        let availH = max(220.0, env.z - env.y);
        let h = lcSmin(rawH, availH, 0.14 * min(rawH, availH));
        let extent = 1.42 * r + abs(lc.windShear.z) * h;
        if (dist > diag + extent) { continue; }

        // Class dominates proximity, so smaller fragments cannot evict towers.
        let score = f32(cls) * 4.0 + r / limits.y + 1.0 - dist / (diag + extent);
        var slot = count;
        if (count == 16u) {
          slot = 0u;
          for (var k = 1u; k < 16u; k++) {
            if (ranks[k] < ranks[slot]) { slot = k; }
          }
          if (score <= ranks[slot]) { continue; }
        } else {
          count++;
        }
        ranks[slot] = score;
        let flags = cls | (u32(round(lc.meteoA.z * 255.0)) << 8u) |
          select(0u, 65536u, cls == 0u && shape.y < 0.45) |
          select(0u, 131072u, cls == 2u);
        ucLow3dPlumes[first + slot] = Low3DPlume(
          vec4f(pos - lc.airmassShift.xy, env.y, r),
          vec4f(h, env.z, shear), seed, flags,
          0.35 + 0.9 * shape.z, 0.25 * f32(cls) + 0.5 * shape.w
        );
      }
    }
  }
  ucLow3dPlumeCounts[tileIdx] = count;
}
