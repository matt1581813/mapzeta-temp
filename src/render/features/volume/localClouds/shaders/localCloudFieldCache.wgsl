// Two ordered dispatches. The first volume stores density and zenith optical depth.
// The second stores directional optical depth, zenith depth, lateral visibility and density.
@group(1) @binding(11) var lcProfile: texture_3d<f32>;
@group(2) @binding(0) var lcColumnOut: texture_storage_2d<rgba16float, write>;
@group(2) @binding(1) var lcProfileOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(2) var lcLightOut: texture_storage_3d<rgba16float, write>;

fn lcMax4(v: vec4f) -> f32 {
  return max(max(v.x, v.y), max(v.z, v.w));
}

@compute @workgroup_size(8, 8)
fn lcBuildColumns(@builtin(global_invocation_id) id: vec3u) {
  let cell = vec2i(id.xy);
  let en = (vec2f(cell) + vec2f(0.5) - lcGridOrigin()) * (LC_PITCH * lc.cloudGeom.z);
  let rel = en.x * lc.localEast.xyz + en.y * lc.localNorth.xyz;
  let p = lcToRefPos(rel, 0.0) + lc.cloudFlow.xyz + LC_FIELD_BIAS;
  let uv = lcWeatherUV(p);
  // These bounds follow from monotonicity on the weather bilinear patch.
  // Neither the coarse density nor the column integral is an emptiness test.
  let low = lcFloorH(lcMax4(textureGather(2, lcWeatherMapTex, lcRepeatLinear, uv))) - 0.002;
  let high = lcRoofH(lcMax4(textureGather(1, lcWeatherMapTex, lcRepeatLinear, uv))) + 0.003;
  let count = i32(textureDimensions(lcProfileOut).z);
  let scale = lcCloudExtinctionCoeff() * lc.cloudGeom.y / f32(count);
  var tau = 0.0;
  var centroid = 0.0;
  for (var k = count - 1; k >= 0; k--) {
    let h = (f32(k) + 0.5) / f32(count);
    let rho = lcMacroDensityOnly(rel, h, LC_PITCH * 0.44);
    let increment = rho * scale;
    textureStore(lcProfileOut, vec3i(cell, k), vec4f(rho, tau + 0.5 * increment, 0.0, 0.0));
    tau += increment;
    centroid += h * increment;
  }
  textureStore(lcColumnOut, cell, vec4f(tau, low, high, centroid / max(tau, 0.0001)));
}

fn lcGap(uv: vec2f) -> f32 {
  let tau = textureSampleLevel(lcColumns, lcClampLinear, uv, 0.0).x;
  return 0.68 / (1.0 + 0.43 * tau) + 0.32 / (1.0 + 0.065 * tau);
}

fn lcSkyRing(uv: vec2f, delta: vec2f) -> f32 {
  let side = vec2f(-delta.y, delta.x);
  return 0.25 * (lcGap(uv + delta) + lcGap(uv - delta) + lcGap(uv + side) + lcGap(uv - side));
}

@compute @workgroup_size(8, 8)
fn lcBuildLighting(@builtin(global_invocation_id) id: vec3u) {
  let cell = vec2i(id.xy);
  let uv = (vec2f(cell) + vec2f(0.5)) / LC_GRID;
  let invWidth = 1.0 / (LC_GRID * LC_PITCH * lc.cloudGeom.z);
  let gaps = 0.46 * lcSkyRing(uv, vec2f(600.0, 0.0) * invWidth)
           + 0.34 * lcSkyRing(uv, vec2f(1556.0, 1556.0) * invWidth)
           + 0.20 * lcSkyRing(uv, vec2f(4920.0, -2460.0) * invWidth);
  let sun = select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0);
  let slope = dot(sun, lc.localUp.xyz);
  let travel = vec2f(dot(sun, lc.localEast.xyz), dot(sun, lc.localNorth.xyz)) * invWidth;
  let count = i32(textureDimensions(lcProfile).z);
  let taps = i32(lc.cloudAnchor.z);
  let depth = lc.cloudGeom.y;
  for (var k = 0; k < count; k++) {
    let h = (f32(k) + 0.5) / f32(count);
    let here = textureLoad(lcProfile, vec3i(cell, k), 0);
    let reach = min(9500.0, (1.0 - h) * depth / max(0.03, slope));
    var tau = 0.0;
    var start = 0.0;
    for (var j = 1; j <= taps; j++) {
      let u = f32(j) / f32(taps);
      let end = reach * u * u;
      let t = 0.5 * (start + end);
      let z = h + t * (slope + 0.5 * t / lc.planet.x) / depth;
      if (z < 0.0 || z > 1.0) {
        break;
      }
      let rho = textureSampleLevel(lcProfile, lcClampLinear, vec3f(uv + travel * t, z), 0.0).r;
      tau += rho * (end - start);
      start = end;
    }
    textureStore(lcLightOut, vec3i(cell, k), vec4f(tau * lcCloudExtinctionCoeff(), here.g, gaps, here.r));
  }
}
