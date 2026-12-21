// RG stores the near slices, BA the far slices. Each pair is
// density and zenith optical depth from the slice centre to the cloud top.
@group(1) @binding(13) var lcProfile: texture_3d<f32>;
@group(2) @binding(0) var lcColumnOut: texture_storage_2d_array<rgba16float, write>;
@group(2) @binding(1) var lcProfileOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(2) var lcLightOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(5) var lcSourceOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(6) var lcOrdersOut: texture_storage_3d<rgba16float, write>;

struct LcProfileColumn {
  base: vec3f,
  climate: vec4f,
  growth: LcGrowth,
  bounds: vec2f,
  foot: f32,
};

fn lcMax4(v: vec4f) -> f32 {
  return max(max(v.x, v.y), max(v.z, v.w));
}

// Bound every weather bilinear patch touching this square, including wrap.
// The base plane is independent of h. B lowers the floor and G raises the roof.
// The padding covers texel-boundary roundoff and rounding to the half-float column.
fn lcBounds(uv: vec2f, pitchRef: f32) -> vec2f {
  let centre = fract(uv) * 512.0 - vec2f(0.5);
  let radius = vec2f(0.5 * pitchRef * (512.0 / LC_CELL_PERIOD) + 0.0625);
  let first = vec2i(floor(centre - radius));
  let last = vec2i(floor(centre + radius)) + vec2i(1);
  var peak = vec2f(0.0);
  for (var y = first.y; y <= last.y; y += 2) {
    for (var x = first.x; x <= last.x; x += 2) {
      let corner = (vec2f(f32(x), f32(y)) + vec2f(1.0)) / 512.0;
      let g = textureGather(1, lcWeatherMapTex, lcRepeatLinear, corner);
      let b = textureGather(2, lcWeatherMapTex, lcRepeatLinear, corner);
      peak = max(peak, vec2f(lcMax4(g), lcMax4(b)));
    }
  }
  // Both top terms increase with growth on [0,1]. Evaluate at growth=1.
  let towerMax = 0.99 + (lc.organization.z - 0.55) * 0.68 * 0.42;
  let topMax = mix(towerMax, 0.84, lc.organization.w * lc.organization.w);
  return vec2f(lcFloorH(peak.y) - 0.002, min(lcRoofH(peak.x), topMax) + 0.003);
}

fn lcProfileColumn(cell: vec2i, pitch: f32) -> LcProfileColumn {
  let pitchRef = pitch / lc.cloudGeom.z;
  let en = (vec2f(cell) + vec2f(0.5) - lcGridOrigin(pitch)) * pitchRef;
  let xz = lc.cloudAnchor.xy + en + lc.cloudFlow.xz + LC_FIELD_BIAS.xz;
  let base = vec3f(xz.x, LC_REF_BASE + LC_FIELD_BIAS.y, xz.y);
  let uv = lcWeatherUV(base);
  let climate = textureSampleLevel(lcWeatherMapTex, lcRepeatLinear, uv, 0.0);
  return LcProfileColumn(base, climate, lcGrowthAt(base, climate), lcBounds(uv, pitchRef), pitchRef * 0.44);
}

fn lcSlice(c: LcProfileColumn, h: f32) -> f32 {
  let p = c.base + vec3f(0.0, h * lc.cloudGeom.y / lc.cloudGeom.z, 0.0);
  let m = lcLayerAt(p, h, c.foot, c.climate, c.growth);
  let rho = lcMacroDensity(m);
  if (lcTier > 0u && rho <= 0.0 && m.valid && m.mass > -0.09) {
    // Tight conservative occupancy floor (still wider than carved wisps and 3x3x3 dilated in lcScatterFinal).
    return 0.00015;
  }
  return rho;
}

@compute @workgroup_size(8, 8)
fn lcBuildColumns(@builtin(global_invocation_id) id: vec3u) {
  let cell = vec2i(id.xy);
  let a = lcProfileColumn(cell, lcNearPitch());
  let b = lcProfileColumn(cell, lcFarPitch());
  let counts = vec2f(f32(lcNearCount), f32(lcFarCount));
  let scale = vec2f(lcCloudExtinctionCoeff() * lc.cloudGeom.y) / counts;
  var tau = vec2f(0.0);
  var moment = vec2f(0.0);
  for (var k = lcNearCount - 1; k >= 0; k--) {
    let h = vec2f(f32(k) + 0.5) / counts;
    var rho = vec2f(lcSlice(a, h.x), 0.0);
    if (k < lcFarCount) {
      rho.y = lcSlice(b, h.y);
    }
    let stepTau = rho * scale;
    let above = tau + 0.5 * stepTau;
    textureStore(lcProfileOut, vec3i(cell, k), vec4f(rho.x, above.x, rho.y, above.y));
    tau += stepTau;
    moment += h * stepTau;
  }
  let centre = moment / max(tau, vec2f(0.0001));
  textureStore(lcColumnOut, cell, 0, vec4f(tau.x, a.bounds, centre.x));
  textureStore(lcColumnOut, cell, 1, vec4f(tau.y, b.bounds, centre.y));
}

fn lcProfileDensity(en: vec2f, h: f32) -> f32 {
  let w = lcFieldWeights(en);
  var rho = 0.0;
  if (w.y < 1.0) {
    // en is in world metres and h already includes the curvature of this probe.
    let xz = lc.cloudAnchor.xy + en / lc.cloudGeom.z;
    let refPos = vec3f(xz.x, LC_REF_BASE + h * lc.cloudGeom.y / lc.cloudGeom.z, xz.y);
    rho = lcMacroDensity(lcEvalMacroField(refPos, h, 0.44 * lcFarPitch() / lc.cloudGeom.z));
  }
  if (w.y > 0.0 && w.x < 1.0) {
    let n = f32(lcFarCount);
    let z = clamp(n * h, 0.5, n - 0.5) / f32(lcNearCount);
    let uv = vec3f(lcGridUv(en, lcFarPitch()), z);
    rho = mix(rho, textureSampleLevel(lcProfile, lcClampLinear, uv, 0.0).b, w.y);
  }
  if (w.x > 0.0) {
    let uv = vec3f(lcGridUv(en, lcNearPitch()), h);
    rho = mix(rho, textureSampleLevel(lcProfile, lcClampLinear, uv, 0.0).r, w.x);
  }
  return rho;
}

// Local ENU ordinates in antipodal pairs. The shallow pair sees lateral gaps,
// the oblique pair sees adjacent lobes and the lower hemisphere sees ground.
fn lcOrdinate(i: i32) -> vec3f {
  let axes = array<vec3f, 5>(
    vec3f(0.0, 0.0, 1.0), vec3f(0.99015, 0.0, 0.1400),
    vec3f(-0.99015, 0.0, 0.1400), vec3f(0.0, 0.84167, 0.5400),
    vec3f(0.0, -0.84167, 0.5400));
  return axes[i % 5] * select(1.0, -1.0, i >= 5);
}

fn lcCellPosition(id: vec3u) -> vec3f {
  let farGrid = i32(id.z) >= lcNearCount;
  let pitch = select(lcNearPitch(), lcFarPitch(), farGrid);
  let k = i32(id.z) - select(0, lcNearCount, farGrid);
  let count = select(lcNearCount, lcFarCount, farGrid);
  let en = (vec2f(id.xy) + vec2f(0.5) - lcGridOrigin(pitch)) * pitch;
  return vec3f(en, (f32(k) + 0.5) / f32(count));
}

fn lcBoundaryTau(p: vec3f, d: vec3f, rho: f32, sigma: f32) -> f32 {
  let depth = lc.cloudGeom.y;
  let reach = min(5200.0, depth * (select(0.0, 1.0, d.z > 0.0) - p.z) / d.z);
  let edges = array<f32, 5>(65.0, 186.0, 480.0, 1350.0, 5200.0);
  var mass = 0.0;
  var start = 0.0;
  for (var j = 0; j < 5; j++) {
    let end = min(reach, edges[j]);
    let t = mix(start, end, select(0.5, 0.6666667, j == 0));
    let v = lcProfileDensity(p.xy + t * d.xy, p.z + t * d.z / depth);
    mass += (end - start) * select(v, 0.25 * rho + 0.75 * v, j == 0);
    start = end;
    if (end >= reach) { break; }
  }
  return sigma * mass;
}

@compute @workgroup_size(8, 8)
fn lcBuildLighting(@builtin(global_invocation_id) rawId: vec3u) {
  let zOffset = u32(max(0.0, lc.ozoneExtinction.w) + 0.5);
  let id = vec3u(rawId.xy, rawId.z + zOffset);
  if (i32(id.z) >= lcNearCount + lcFarCount) {
    return;
  }
  let p = lcCellPosition(id);
  let farGrid = i32(id.z) >= lcNearCount;
  let cell = vec3i(id) - vec3i(0, 0, select(0, lcNearCount, farGrid));
  let profile = textureLoad(lcProfile, cell, 0);
  let here = select(profile.rg, profile.ba, farGrid);
  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0));
  let travel = lcHorizontal(sun);
  let slope = dot(sun, lc.localUp.xyz) + dot(p.xy, travel) / lc.planet.x;
  let depth = lc.cloudGeom.y;
  let sigma = lcCloudExtinctionCoeff();
  let reach = min(18400.0, (1.0 - p.z) * depth / max(0.01, slope));
  let taps = i32(lc.cloudAnchor.z) * 2;
  var tau = 0.0;
  var start = 0.0;
  for (var j = 1; j <= taps; j++) {
    let u = f32(j) / f32(taps);
    let end = reach * u * u;
    let t = 0.5 * (start + end);
    let z = p.z + t * (slope + 0.5 * t * dot(travel, travel) / lc.planet.x) / depth;
    if (z <= 0.0 || z >= 1.0) { break; }
    tau += sigma * lcProfileDensity(p.xy + travel * t, z) * (end - start);
    start = end;
  }

  let total = textureLoad(lcColumnsAtlas, cell.xy, select(0, 1, farGrid), 0).x;
  let vertical = vec2f(here.y, max(0.0, total - here.y));
  var open = exp(-vertical);
  var tail = lcBoundaryTail(vertical, open);
  for (var i = 1; i < 5; i++) {
    let d = lcOrdinate(i);
    let optical = vec2f(lcBoundaryTau(p, d, here.x, sigma), lcBoundaryTau(p, -d, here.x, sigma));
    let directT = exp(-optical);
    open += directT;
    tail += lcBoundaryTail(optical, directT);
  }
  let value = vec4f(tau, here.y, open.x * 0.2, here.x);
  textureStore(lcLightOut, vec3i(id), value);

  // Unit direct beam and two hemispheres of unit boundary radiance.
  let ambient = 0.1 * open;
  textureStore(lcSourceOut, vec3i(id), vec4f(exp(-tau), ambient, here.x));
  // Seed only the sum. Feeding the closure into lcSource would scatter it three more times.
  textureStore(lcOrdersOut, vec3i(id), vec4f(0.0, 0.0, ambient + 0.1 * tail));
}

fn lcIncident(en: vec2f, h: f32) -> vec4f {
  let w = lcFieldWeights(en);
  var v = vec4f(0.0);
  if (w.x < 1.0 && w.y > 0.0) {
    v = textureSampleLevel(lcSource, lcClampLinear, lcAtlasUv(en, h, true), 0.0) * w.y;
  }
  if (w.x > 0.0) {
    let close = textureSampleLevel(lcSource, lcClampLinear, lcAtlasUv(en, h, false), 0.0);
    v = mix(v, close, w.x);
  }
  return v;
}

// Each dispatch advances only the previous collision source. The accumulator
// is never fed back into the transport, including for sky and ground.
fn lcScatterCore(id: vec3u, writeOccupancy: bool) {
  let p = lcCellPosition(id);
  let centre = textureLoad(lcSource, vec3i(id), 0);
  let sums = textureLoad(lcOrders, vec3i(id), 0);
  let depth = lc.cloudGeom.y;
  let sigma = lcCloudExtinctionCoeff();
  let edges = vec3f(53.0, 176.0, 535.0);
  var incoming = vec3f(0.0);
  for (var i = 0; i < 10; i++) {
    let d = lcOrdinate(i);
    let reach = depth * (select(0.0, 1.0, d.z > 0.0) - p.z) / d.z;
    var tr = 1.0;
    var start = 0.0;
    for (var j = 0; j < 3; j++) {
      let end = min(reach, edges[j]);
      let t = mix(start, end, select(0.5, 0.6666667, j == 0));
      var v = lcIncident(p.xy + t * d.xy, p.z + t * d.z / depth);
      if (j == 0) { v = mix(centre, v, 0.75); }
      let after = tr * exp(-sigma * (end - start) * v.a);
      incoming += (tr - after) * v.rgb;
      tr = after;
      start = end;
      if (end >= reach) { break; }
    }
  }
  let next = incoming * (lcAlbedo() * 0.1);
  var outG = next.g;
  if (writeOccupancy) {
    // Pack exact 3x3x3 conservative max-occupancy into final gen.source.g (unused by march)
    // via 8 trilinear taps at (±0.5, ±0.5, ±0.5), strictly clamped inside Near or Far Z band.
    let farGrid = i32(id.z) >= lcNearCount;
    let zMin = f32(select(0, lcNearCount, farGrid)) + 0.5;
    let zMax = f32(select(lcNearCount, lcNearCount + lcFarCount, farGrid)) - 0.5;
    let invDims = vec3f(1.0 / lcGridSize, 1.0 / lcGridSize, 1.0 / f32(lcNearCount + lcFarCount));
    let c = vec3f(f32(id.x) + 0.5, f32(id.y) + 0.5, f32(id.z) + 0.5);
    var occ = centre.a;
    for (var dz = -1; dz <= 1; dz += 2) {
      let zTap = clamp(c.z + 0.5 * f32(dz), zMin, zMax) * invDims.z;
      for (var dy = -1; dy <= 1; dy += 2) {
        let yTap = clamp(c.y + 0.5 * f32(dy), 0.5, lcGridSize - 0.5) * invDims.y;
        for (var dx = -1; dx <= 1; dx += 2) {
          let xTap = clamp(c.x + 0.5 * f32(dx), 0.5, lcGridSize - 0.5) * invDims.x;
          occ = max(occ, textureSampleLevel(lcSource, lcClampLinear, vec3f(xTap, yTap, zTap), 0.0).a);
        }
      }
    }
    outG = occ;
  }
  textureStore(lcSourceOut, vec3i(id), vec4f(next.r, outG, next.b, centre.a));
  // Dispatch three holds solar orders 3,2 and boundary orders 1..4 plus the tail.
  textureStore(lcOrdersOut, vec3i(id), vec4f(centre.r, sums.r, sums.ba + next.gb));
}

@compute @workgroup_size(8, 8)
fn lcScatter(@builtin(global_invocation_id) id: vec3u) {
  lcScatterCore(id, false);
}

@compute @workgroup_size(8, 8)
fn lcScatterFinal(@builtin(global_invocation_id) id: vec3u) {
  lcScatterCore(id, true);
}
