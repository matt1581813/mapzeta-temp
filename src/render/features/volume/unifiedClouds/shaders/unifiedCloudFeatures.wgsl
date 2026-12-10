// Pure geometric & density feature contract (8 x vec4f = 32 floats) for M3 Teacher export
// and Student MLP inference. Contains NO preset IDs or fixed world-noise channels so Phase B
// global satellite probability hooks keep full feature compatibility without redesign.

struct UcLightingFeatures {
  groups: array<vec4f, 8>,
};

// 12-dimensional Teacher lighting targets:
//   sunOrders:         1 / 2 / 4 / 8+ order solar transmission & deep subsurface glow
//   skyVis:            upper / oblique / multi-order sky hemisphere irradiance visibility
//   groundBounce:      multi-bounce Earth-to-cloud underside irradiance factor
//   directionalBounce: +sun / -sun / lateral-A / lateral-B cloud-to-cloud reflected fill
struct UcLightingTargets {
  sunOrders: vec4f,
  skyVis: vec3f,
  groundBounce: f32,
  directionalBounce: vec4f,
};

fn ucEncodeSigma(s: vec4f) -> vec4f {
  return log2(vec4f(1.0) + max(vec4f(0.0), s * 1000.0)) * 0.16;
}

fn ucEncodeTau(t: vec4f) -> vec4f {
  return log2(vec4f(1.0) + max(vec4f(0.0), t)) * 0.15;
}

fn ucProbeSigma(relPos: vec3f, dir: vec3f, distM: f32, footprintM: f32) -> f32 {
  let q = relPos + dir * distM;
  let dh = ucHeightDelta(q);
  let h = uc.cameraUp.w + dh;
  return ucEvaluateDensity(q, h, dh, max(footprintM, 35.0), length(q), 0u).sigma;
}

fn ucExtractLightingFeatures(
  relPos: vec3f,
  eval: UcDensityEval,
  lightDir: vec3f,
  footprintM: f32
) -> UcLightingFeatures {
  let up = ucUnitUpAt(relPos);
  let muLight = dot(up, lightDir);
  let refAxis = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(up.x) > 0.8);
  let tA = normalize(cross(up, refAxis));
  let tB = cross(up, tA);

  // Near-to-far solar optical probes along light direction.
  let s0 = ucProbeSigma(relPos, lightDir, 60.0, footprintM);
  let s1 = ucProbeSigma(relPos, lightDir, 180.0, footprintM);
  let s2 = ucProbeSigma(relPos, lightDir, 460.0, footprintM);
  let s3 = ucProbeSigma(relPos, lightDir, 1100.0, footprintM);
  let s4 = ucProbeSigma(relPos, lightDir, 2600.0, footprintM);
  let s5 = ucProbeSigma(relPos, lightDir, 6200.0, footprintM);

  let tauNear = s0 * 95.0 + s1 * 175.0 + s2 * 380.0;
  let tauMid = s3 * 880.0 + s4 * 2100.0;
  let tauFar = s5 * 4600.0;
  let tauTotal = tauNear + tauMid + tauFar;

  // Vertical and oblique hemispherical enclosure probes (pure local geometry).
  let u0 = ucProbeSigma(relPos, up, 160.0, footprintM);
  let u1 = ucProbeSigma(relPos, up, 520.0, footprintM);
  let d0 = ucProbeSigma(relPos, -up, 160.0, footprintM);
  let d1 = ucProbeSigma(relPos, -up, 520.0, footprintM);
  let tauUp = u0 * 240.0 + u1 * 560.0;
  let tauDown = d0 * 240.0 + d1 * 560.0;

  let ob0 = normalize(up * 0.55 + tA * 0.835);
  let ob1 = normalize(up * 0.55 - tA * 0.418 + tB * 0.723);
  let ob2 = normalize(up * 0.55 - tA * 0.418 - tB * 0.723);
  let o0 = ucProbeSigma(relPos, ob0, 420.0, footprintM);
  let o1 = ucProbeSigma(relPos, ob1, 420.0, footprintM);
  let o2 = ucProbeSigma(relPos, ob2, 420.0, footprintM);

  // Opposite-to-light neighbor probe captures sunlit wall bouncing into dark cloud valley.
  let opp = normalize(up * 0.35 - lightDir * 0.937);
  let b0 = ucProbeSigma(relPos, opp, 320.0, footprintM);
  let b1 = ucProbeSigma(relPos, opp, 920.0, footprintM);

  var feat: UcLightingFeatures;
  feat.groups[0] = vec4f(eval.heightFrac, eval.dimProfile, eval.macroCov, eval.cloudType);
  feat.groups[1] = vec4f(muLight, sqrt(max(0.0, 1.0 - muLight * muLight)), uc.cloudShape.y * 0.33, (uc.shell.y - uc.shell.x) * 0.0002);
  feat.groups[2] = ucEncodeSigma(vec4f(eval.sigma, s0, s1, s2));
  feat.groups[3] = ucEncodeSigma(vec4f(s3, s4, s5, (o0 + o1 + o2) * 0.333333));
  feat.groups[4] = ucEncodeTau(vec4f(tauNear, tauMid, tauFar, tauTotal));
  feat.groups[5] = ucEncodeTau(vec4f(tauUp, tauDown, b0 * 480.0, b1 * 920.0));
  feat.groups[6] = ucEncodeSigma(vec4f(u0, d0, o0, o1));
  feat.groups[7] = vec4f(ucEncodeSigma(vec4f(o2, b0, b1, 0.0)).xyz, dot(uc.groundAlbedo.rgb, vec3f(0.2126, 0.7152, 0.0722)));
  return feat;
}
