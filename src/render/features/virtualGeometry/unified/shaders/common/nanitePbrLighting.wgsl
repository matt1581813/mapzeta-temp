// Physically-based Cook-Torrance GGX shading + UE 5.9 Geometric Specular AA + ENU-aligned hemisphere IBL for Nanite PBR.
const NANITE_PBR_PI: f32 = 3.14159265359;

fn nanitePbrD_GGX(noH: f32, alpha: f32) -> f32 {
  let a2 = alpha * alpha;
  let d = noH * noH * (a2 - 1.0) + 1.0;
  return a2 / (NANITE_PBR_PI * d * d + 1e-7);
}

// UE 5.9 Vis_SmithJointApprox (BRDF.ush): height-correlated visibility term cancelling the 1/(4*noV*noL) grazing singularity.
fn nanitePbrVis_SmithJointApprox(alpha: f32, noV: f32, noL: f32) -> f32 {
  let visSmithV = noL * (noV * (1.0 - alpha) + alpha);
  let visSmithL = noV * (noL * (1.0 - alpha) + alpha);
  return 0.5 / max(visSmithV + visSmithL, 1e-5);
}

// UE 5.9 NormalCurvatureToRoughness (MaterialTemplate.ush) + sub-pixel faceted bevel & normal-map minification AA.
// Broadens roughness strictly on curved/grazing/sub-pixel edges so TAA variance clamping never flickers on thin ledges or mullions.
fn nanitePbrSpecularAaRoughness(
  baseRough: f32,
  dGeoNdx: vec3f,
  dGeoNdy: vec3f,
  subpixelTriMetric: f32,
  normalMinification: f32
) -> f32 {
  let curvSq = dot(dGeoNdx, dGeoNdx) + dot(dGeoNdy, dGeoNdy);
  let curvVar = min(0.38 * curvSq, 0.22);
  let subpixelVar = smoothstep(0.35, 1.65, subpixelTriMetric) * 0.20;
  let mipVar = clamp(normalMinification * 0.025, 0.0, 0.10);
  let baseR = clamp(baseRough, 0.08, 1.0);
  return clamp(sqrt(baseR * baseR + curvVar + subpixelVar + mipVar), 0.08, 1.0);
}

fn nanitePbrF_Schlick(cosTheta: f32, f0: vec3f) -> vec3f {
  let x = clamp(1.0 - cosTheta, 0.0, 1.0);
  let x2 = x * x;
  return f0 + (vec3f(1.0) - f0) * (x2 * x2 * x);
}

fn nanitePbrF_SchlickRoughness(cosTheta: f32, f0: vec3f, rough: f32) -> vec3f {
  let x = clamp(1.0 - cosTheta, 0.0, 1.0);
  let x2 = x * x;
  return f0 + (max(vec3f(1.0 - rough), f0) - f0) * (x2 * x2 * x);
}

fn nanitePbrEvalLight(
  n: vec3f,
  v: vec3f,
  l: vec3f,
  radiance: vec3f,
  albedo: vec3f,
  rough: f32,
  metal: f32,
  f0: vec3f
) -> vec3f {
  let noL = max(dot(n, l), 0.0);
  if (noL <= 0.0) {
    return vec3f(0.0);
  }
  let halfSum = v + l;
  let halfLen = length(halfSum);
  let h = select(n, halfSum / halfLen, halfLen > 1e-5);
  let noV = max(dot(n, v), 0.05);
  let noH = max(dot(n, h), 0.0);
  let voH = max(dot(v, h), 0.0);
  let alpha = max(rough * rough, 0.0064);
  let d = nanitePbrD_GGX(noH, alpha);
  let vis = nanitePbrVis_SmithJointApprox(alpha, noV, noL);
  let f = nanitePbrF_Schlick(voH, f0);
  let spec = min(vec3f(d * vis) * f, vec3f(6.0));
  let kd = (vec3f(1.0) - f) * (1.0 - metal);
  return (kd * albedo / NANITE_PBR_PI + spec) * radiance * noL;
}

// Build an orthonormal ENU-like basis around local zenith `up` so IBL and key/fill/rim lights stay
// physically upright anywhere on the WGS84 ellipsoid.
fn nanitePbrEnvSample(dir: vec3f, east: vec3f, north: vec3f, up: vec3f, rough: f32) -> vec3f {
  let d = vec3f(dot(dir, east), dot(dir, up), dot(dir, north));
  let sky = mix(vec3f(0.08, 0.09, 0.11), vec3f(0.28, 0.32, 0.38), clamp(d.y * 0.5 + 0.5, 0.0, 1.0));
  let sharp = mix(16.0, 2.0, rough);
  let box1 = pow(max(dot(d, normalize(vec3f(0.55, 0.78, 0.45))), 0.0), sharp) * 2.0;
  let box2 = pow(max(dot(d, normalize(vec3f(-0.75, 0.42, 0.50))), 0.0), sharp * 0.8) * 1.15;
  let rim = pow(max(dot(d, normalize(vec3f(0.0, 0.55, -0.84))), 0.0), sharp * 1.2) * 1.3;
  let strip = smoothstep(0.68 - rough * 0.35, 0.92, d.y) * smoothstep(0.55 + rough * 0.3, 0.1, abs(d.x)) * 1.15;
  return sky + vec3f(1.0, 0.98, 0.95) * (box1 + strip) + vec3f(0.80, 0.90, 1.0) * (box2 + rim);
}

fn shadeNanitePbrSurface(
  albedo: vec3f,
  ao: f32,
  rough: f32,
  metal: f32,
  worldNormal: vec3f,
  viewDir: vec3f,
  enuUp: vec3f,
  hdrScale: f32
) -> vec3f {
  let up = normalize(enuUp);
  let refAxis = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(up.z) > 0.92);
  let east = normalize(cross(refAxis, up));
  let north = cross(up, east);

  let n = normalize(worldNormal);
  let v = normalize(viewDir);
  let f0 = mix(vec3f(0.04), albedo, metal);

  let lKey = normalize(east * 0.55 + up * 0.80 + north * 0.55);
  let lFill = normalize(east * -0.75 + up * 0.45 + north * 0.50);
  let lRim = normalize(east * 0.10 + up * 0.55 + north * -0.82);

  var lo = vec3f(0.0);
  lo += nanitePbrEvalLight(n, v, lKey, vec3f(2.2, 2.15, 2.05), albedo, rough, metal, f0);
  lo += nanitePbrEvalLight(n, v, lFill, vec3f(0.95, 1.05, 1.20), albedo, rough, metal, f0);
  lo += nanitePbrEvalLight(n, v, lRim, vec3f(1.10, 1.15, 1.25), albedo, rough, metal, f0);

  let r = reflect(-v, n);
  let noV = max(dot(n, v), 0.05);
  let fEnv = nanitePbrF_SchlickRoughness(noV, f0, rough);
  let envDiff = nanitePbrEnvSample(n, east, north, up, 0.95) * albedo * (vec3f(1.0) - fEnv) * (1.0 - metal) * 0.60;
  let envSpec = nanitePbrEnvSample(r, east, north, up, rough) * fEnv * (1.0 - rough * 0.52) * 0.85;

  return ((envDiff + envSpec) * ao + lo) * hdrScale;
}
