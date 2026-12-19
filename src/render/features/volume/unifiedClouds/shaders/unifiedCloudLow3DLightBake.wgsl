@group(1) @binding(0) var<uniform> lc: Low3DParams;
@group(1) @binding(1) var ucLow3dFieldTex: texture_3d<f32>;
@group(1) @binding(2) var<storage, read> ucLow3dBricks: array<vec2u>;
@group(1) @binding(3) var ucLow3dSkyViewTex: texture_2d<f32>;
@group(1) @binding(4) var ucLow3dTransTex: texture_2d<f32>;
@group(1) @binding(5) var ucLow3dAtmoSmallTex: texture_2d_array<f32>;
@group(1) @binding(6) var ucLow3dLightOut: texture_storage_3d<rgba16float, write>;
@group(1) @binding(7) var<storage, read_write> ucLow3dSkyAmbOut: Low3DSkyAmb;

fn lcTransmittance(h: f32, mu: f32) -> vec3f {
  let r = uc.planet.x + h;
  let top = uc.planet.y;
  let rho = sqrt(h * (2.0 * uc.planet.x + h));
  let horizon = -rho / r;
  let limb = smoothstep(horizon - 0.0038, horizon + 0.0055, mu);
  let b = r * max(mu, horizon + 0.0004);
  let d = sqrt(b * b + (top - r) * (top + r)) - b;
  let bigH = sqrt((top - uc.planet.x) * (top + uc.planet.x));
  let uv = vec2f((d - (top - r)) / (rho + bigH - (top - r)), rho / bigH);
  let dims = vec2f(textureDimensions(ucLow3dTransTex));
  return limb * textureSampleLevel(ucLow3dTransTex, ucClampLinear, mzHalfTexelUv2(uv, dims), 0.0).rgb;
}

var<workgroup> lcZen: array<vec4f, 128>;
var<workgroup> lcSun: array<vec4f, 128>;
var<workgroup> lcAnti: array<vec4f, 128>;

fn lcSky(u: f32, mu: f32) -> vec3f {
  let h = max(0.0, uc.cameraUp.w);
  let horizon = -sqrt(h * (2.0 * uc.planet.x + h)) / (uc.planet.x + h);
  let t = sqrt((mu - horizon) / (1.0 - horizon));
  let rows = f32(textureDimensions(ucLow3dSkyViewTex).y);
  // Keep the bilinear footprint wholly inside the upper half of the split LUT.
  let v = (0.5 * rows + 0.5 + t * (0.5 * rows - 1.0)) / rows;
  return textureSampleLevel(ucLow3dSkyViewTex, ucRepeatLinear, vec2f(u, v), 0.0).rgb * uc.mieExtinction.w;
}

@compute @workgroup_size(16, 8, 1)
fn ucLow3dSkyReduceMain(
  @builtin(local_invocation_id) id: vec3u,
  @builtin(local_invocation_index) i: u32
) {
  let dir = lcPrimaryDir();
  let horiz = vec2f(dot(dir, uc.localEast.xyz), dot(dir, uc.localNorth.xyz));
  let axis = select(vec2f(1, 0), horiz / max(length(horiz), 1e-6), length(horiz) > 1e-6);
  let u = (f32(id.x) + 0.5) / 16.0;
  let v = (f32(id.y) + 0.5) / 8.0;
  let az = 2.0 * MZ_PI * u;
  let facing = dot(vec2f(cos(az), sin(az)), axis);
  // Equal solid-angle bins in sin(elevation), stratified separately by band.
  let mu = mix(sin(radians(25.0)), 1.0, v);
  let band = vec4f(lcSky(u, v * sin(radians(14.0))), 1.0);
  lcZen[i] = vec4f(lcSky(u, mu), 1.0) * mu;
  lcSun[i] = select(vec4f(0), band, facing > 0.3);
  lcAnti[i] = select(vec4f(0), band, facing < -0.3);

  for (var stride = 64u; stride > 0u; stride >>= 1u) {
    workgroupBarrier();
    if (i < stride) {
      lcZen[i] += lcZen[i + stride];
      lcSun[i] += lcSun[i + stride];
      lcAnti[i] += lcAnti[i + stride];
    }
  }
  if (i == 0u) {
    let muL = dot(dir, uc.cameraUp.xyz);
    let dims = vec2f(textureDimensions(ucLow3dAtmoSmallTex));
    let uv = vec2f((0.5 + 0.5 * muL) * (dims.x - 1.0) + 0.5, 0.5) / dims;
    let irr = textureSampleLevel(ucLow3dAtmoSmallTex, ucClampLinear, uv, 1, 0.0).rgb;
    let flux = select(uc.moonColor.rgb * uc.moonDirLux.w, uc.sunColor.rgb * uc.sunDirLux.w, lc.optics.w > 0.5);
    let bounce = (irr + lcTransmittance(0.0, muL) * max(muL, 0.0)) * flux * uc.groundAlbedo.rgb * MZ_INV_PI;
    ucLow3dSkyAmbOut = Low3DSkyAmb(
      vec4f(lcZen[0].rgb / lcZen[0].w, 0),
      vec4f(lcSun[0].rgb / lcSun[0].w, 0),
      vec4f(lcAnti[0].rgb / lcAnti[0].w, 0),
      vec4f(bounce, 0)
    );
  }
}

fn lcShadowDensity(p: vec3f) -> f32 {
  let g = lcWorldToGnomonic(p);
  let lvl = lcLevel(g.xy);
  if (lvl == 4u || g.z < 0.0 || g.z > lc.anchorNorth.w) { return 0.0; }
  let uvw = lcFieldUvw(lvl, g.x, g.y, g.z);
  let v = textureSampleLevel(ucLow3dFieldTex, ucRepeatLinear, uvw, 0.0);
  let d = lcDecodeSignedD(v.r, lcLevelGeom(lvl).z);
  return lcDecodeSigma(v.g) * smoothstep(-22.0, 22.0, d);
}

fn lcSunDepth(p: vec3f, up: vec3f, h: f32) -> f32 {
  let dir = lcPrimaryDir();
  let r = lc.anchorEast.w + h;
  let b = r * dot(up, dir);
  let c = (lc.anchorNorth.w - h) * (lc.anchorNorth.w + h + 2.0 * lc.anchorEast.w);
  let root = sqrt(b * b + c);
  var endM = min(90000.0, root - b);
  if (b > 0.0) { endM = min(90000.0, c / (root + b)); }
  let groundC = h * (r + lc.anchorEast.w);
  if (b < 0.0 && b * b >= groundC) {
    endM = min(endM, groundC / (-b + sqrt(b * b - groundC)));
  }
  let startM = lc.airmassShift.w;
  if (endM <= startM) { return 0.0; }
  let ratio = pow(endM / startM, 0.05);
  var s = startM;
  var tau = 0.0;
  for (var j = 0; j < 20; j++) {
    let nextM = s * ratio;
    tau += (nextM - s) * lcShadowDensity(p + dir * (0.5 * (s + nextM)));
    s = nextM;
  }
  return tau;
}

fn lcVisibility(p: vec3f, dir: vec3f, span: f32, steps: i32) -> f32 {
  var tau = 0.0;
  var s = 0.0;
  for (var j = 1; j <= steps; j++) {
    let t = f32(j) / f32(steps);
    let nextM = span * t * t;
    tau += (nextM - s) * lcShadowDensity(p + dir * (0.5 * (s + nextM)));
    s = nextM;
  }
  // Eddington two-stream diffuse transmittance for conservative water clouds (omega_0 ~ 0.9999, g ~ 0.85):
  // Ambient sky light diffuses through cloud layers as 1 / (1 + 0.13 * tau), NOT black-soot exp(-0.55 * tau)!
  return 1.0 / (1.0 + 0.13 * tau);
}

@compute @workgroup_size(4, 4, 4)
fn ucLow3dLightBakeMain(@builtin(global_invocation_id) id: vec3u) {
  if (id.y >= lc.bakeCtrl.z || id.z >= lc.bakeMeta.x) { return; }
  let lvl = lc.bakeCtrl.x;
  let ij = vec2i(id.xy + vec2u(0u, lc.bakeCtrl.y));
  let center = lcLevelCenter(lvl);
  let xy = center.xy + (vec2f(ij) - 63.5) * (2.0 * lcLevelGeom(lvl).y);
  let h = f32(id.z) / f32(lc.bakeMeta.x - 1u) * lc.anchorNorth.w;
  let p = lcGnomonicToRelPos(xy.x, xy.y, h);
  let up = ucUnitUpAt(p);
  let east = normalize(cross(lc.anchorNorth.xyz, up));
  let north = cross(up, east);
  var zen = lcVisibility(p, up, 3400.0, 6);
  var lat = 0.0;
  var gnd = lcVisibility(p, -up, 2800.0, 5);
  for (var j = 0u; j < 4u; j++) {
    let axis = array(east, -east, north, -north)[j];
    zen += 0.70710678 * lcVisibility(p, (up + axis) * 0.70710678, 3400.0, 6);
    lat += lcVisibility(p, 0.98480775 * axis + 0.17364818 * up, 3600.0, 5);
    if (j < 2u) {
      gnd += lcVisibility(p, 0.76604444 * axis - 0.64278761 * up, 2800.0, 5);
    }
  }
  let dst = vec3i((ij + vec2i(center.zw) / 2) & vec2i(127), i32(lc.bakeCtrl.w + id.z));
  textureStore(ucLow3dLightOut, dst, vec4f(
    lcSunDepth(p, up, h), zen / (1.0 + 4.0 * 0.70710678), lat * 0.25, gnd / 3.0
  ));
}
