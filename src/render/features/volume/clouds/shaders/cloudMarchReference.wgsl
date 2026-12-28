// Reference (lcTier == 0u) and CloudLab volumetric cloud density/radiance evaluators.
// Linked ONLY for `reference` tier in CloudScenePass and standalone CloudLabRenderer;
// never compiled into runtime Ultra/High/Medium/Low pipelines.
// Requires: cloudFieldCore.wgsl + cloudMarchCommon.wgsl.

// One low shell. The MRT stores premultiplied linear HDR / lutRadScale and metres.
struct LcMarchOut {
  @location(0) color: vec4f,
  @location(1) distM: f32,
};

// Lab pipeline specializations. Default frames attach no diagnostic buffers.
override lcProbe: u32 = 0u;
override lcSubsteps: u32 = 1u;
override lcSkip: bool = true;
override lcPattern: u32 = 0u;
override lcFilterScale: f32 = 1.0;

fn lcJitterStatic(pixel: vec2u) -> vec2f {
  let addr = pixel & vec2u(63u);
  return textureLoad(lcBlueNoiseTex, vec2i(addr), 0).ra;
}

fn lcJitter(pixel: vec2u) -> vec2f {
  // Reference mode retains exact fixed sequence.
  let blue = lcJitterStatic(pixel);
  return fract(blue + vec2f(0.37, 0.61) * f32(lcPattern));
}

// X is extinction density. YZ are the lifting fraction and uncarved density
// for the diagnostic quadrature. Footprints use reference metres.
fn lcDensity(p: vec3f, foot: f32) -> vec3f {
  let h = (lcHeightAt(p) - lc.cloudGeom.x) / lc.cloudGeom.y;
  let m = lcEvalMacroField(lcToRefPos(p, h), h, foot);
  if (!m.valid) {
    return vec3f(0.0);
  }
  let tower = smoothstep(0.13, 0.58, m.hCol) * (1.0 - m.calmSheet);
  let edge = 1.0 - smoothstep(0.14, 0.46, min(m.mass, m.base));
  let support = smoothstep(-0.17, -0.025, m.mass);
  let amount = lc.cloudWeather.w * support * edge * (1.0 - 0.68 * m.calmSheet)
             * (1.0 - smoothstep(10.0, 46.0, foot));
  var mass = m.mass;
  if (amount > 0.0) {
    let flow = lc.cloudFlow.xyz;
    let curlUv = (m.q.xz + flow.xz * 0.04) / 1590.0 + m.hCol * vec2f(0.12, -0.09);
    let curl = textureSampleLevel(lcCurlNoiseTex, lcRepeatLinear, curlUv,
                                  log2(max(1.0, foot * (128.0 / 1590.0)))) * 2.0 - vec4f(1.0);
    let q = m.q + vec3f(curl.x, 0.32 * curl.z, curl.y) * mix(37.0, 19.0, tower)
          + (m.billow.gar - vec3f(0.49)) * vec3f(54.0, -37.0, 48.0);
    let mid = lcDetailGrain4((q.yzx + flow.yzx * 0.06) / 386.0 + vec3f(0.18, 0.27, 0.09),
                             log2(max(1.0, foot * (78.0 / 386.0))));
    // Rounded Worley maxima build lobes. Their saddles cut narrower seams.
    let bud = mid.r - 0.48;
    var carve = mix(0.16, 0.31, tower) * bud + 0.074 * (mid.g - 0.54)
              + 0.065 * (mid.b - 0.48) - 0.032 * tower * (1.0 - smoothstep(0.20, 0.45, mid.r));
    // Only the shoulders of coherent parent lobes carry subsidiary clefts.
    let parent = smoothstep(0.35, 0.67, m.billow.r) * (1.0 - m.calmSheet);
    let fold = parent * smoothstep(0.21, 0.55, m.hCol) * (1.0 - smoothstep(4.0, 17.0, foot));
    carve += fold * (0.078 * bud - 0.058 * (1.0 - smoothstep(0.20, 0.50, mid.r)));
    let fine = 1.0 - smoothstep(2.8, 11.5, foot);
    if (fine > 0.0) {
      let nested = q.zxy + (mid.gbr - vec3f(0.5)) * vec3f(23.0, -17.0, 28.0);
      let small = lcDetailGrain4((nested + flow.zxy * 0.13) / 137.0 + vec3f(0.07, 0.53, 0.31),
                                 log2(max(1.0, foot * (72.0 / 137.0))));
      carve += fine * (0.072 + 0.050 * tower) * (small.r - 0.48);
      let rim = (1.0 - smoothstep(0.02, 0.16, min(mass, m.base))) * (1.0 - smoothstep(1.1, 4.2, foot));
      if (rim > 0.0) {
        let wisp = lcDetailGrain4((q + flow * 0.16 + (small.rgb - vec3f(0.5)) * 9.0)
                                  / vec3f(54.0, 46.0, 61.0), log2(max(1.0, foot * 1.30)));
        carve += rim * (0.034 * (wisp.g - 0.54) + 0.019 * (wisp.b - 0.48));
      }
    }
    mass += amount * carve * (0.69 + 0.61 * tower);
  }
  var body = 0.0;
  if (lcProbe == 5u) { body = lcBody(m, m.mass, foot); }
  return vec3f(lcBody(m, mass, foot), m.condensation, body);
}

fn lcMacroAt(p: vec3f, foot: f32) -> f32 {
  let h = (lcHeightAt(p) - lc.cloudGeom.x) / lc.cloudGeom.y;
  return lcMacroDensityOnly(p, h, foot);
}

// Trace the first optical interval with the moving detailed medium. Use the
// cumulative cache only at the far endpoint, never again at the start.
// X is the complete optical depth, Y the resolved first interval alone.
fn lcSolarPath(p: vec3f, sun: vec3f, rho: f32, foot: f32, reach: f32, sigma: f32) -> vec2f {
  let first = min(43.0, reach);
  let r = lcDensity(p + sun * (first * 0.6666667), foot).x;
  var mass = first * (0.25 * rho + 0.75 * r);
  let firstTau = sigma * mass;
  if (first >= reach) { return vec2f(firstTau); }
  let end = min(reach, 146.0);
  mass += (end - first) * lcMacroAt(p + sun * (0.5 * (first + end)), max(foot, 5.0));
  if (end >= reach) { return vec2f(sigma * mass, firstTau); }
  let q = p + sun * end;
  let en = lcHorizontal(q);
  let w = lcSampleFieldWeights(en);
  var tail = 0.0;
  if (w.y < 1.0) {
    let edges = array<f32, 6>(353.0, 744.0, 1530.0, 3280.0, 7630.0, 18400.0);
    var start = end;
    for (var i = 0; i < 6; i++) {
      let stop = min(reach, edges[i]);
      let ds = stop - start;
      let scale = max(foot, min(144.0, 0.34 * ds) / lc.cloudGeom.z);
      tail += sigma * ds * lcMacroAt(p + sun * (0.5 * (start + stop)), scale);
      start = stop;
      if (stop >= reach) { break; }
    }
  }
  if (w.y > 0.0) {
    let h = (lcHeightAt(q) - lc.cloudGeom.x) / lc.cloudGeom.y;
    if (h > 0.0 && h < 1.0) { tail = mix(tail, lcSampleReadLight(en, h, w.x).r, w.y); }
  }
  return vec2f(sigma * mass + tail, firstTau);
}

fn lcCachedIrradiance(en: vec2f, h: f32, farGrid: bool) -> LcIrradiance {
  let uv = lcSampleAtlasUv(en, h, farGrid);
  let current = textureSampleLevel(lcSource, lcClampLinear, uv, 0.0);
  let sums = textureSampleLevel(lcOrders, lcClampLinear, uv, 0.0);
  let nearW = select(1.0, 0.0, farGrid);
  let medium = lcSampleReadLight(en, h, nearW);
  let below = max(0.0, lcSampleReadColumn(en, nearW).x - medium.y);
  return LcIrradiance(vec3f(sums.gr, current.r), sums.ba, medium, below);
}

fn lcIrradiance(p: vec3f, h: f32, up: vec3f, rho: f32, tau: f32, sigma: f32) -> LcIrradiance {
  let en = lcHorizontal(p);
  let w = lcSampleFieldWeights(en);
  var field: LcIrradiance;
  if (w.y < 1.0) {
    // Beyond 41.6 km close the angular mean locally with the two actual
    // half-column optical depths. Every extra collision costs another capture.
    let span = vec2f(1.0 - h, h) * lc.cloudGeom.y;
    let foot = 0.44 * lcFarPitch() / lc.cloudGeom.z;
    let r = vec2f(lcMacroAt(p + up * (0.5 * span.x), foot),
                  lcMacroAt(p - up * (0.5 * span.y), foot));
    let optical = sigma * span * (vec2f(0.25 * rho) + 0.75 * r);
    let open = exp(-optical);
    let capture = lcAlbedo() * (1.0 - 0.5 * (open.x + open.y));
    let second = capture * exp(-tau);
    let third = capture * second;
    field.solar = vec3f(second, third, capture * third);
    field.diffuse = 0.5 * (open * (1.0 + capture * (1.0 + capture * (1.0 + capture)))
                         + lcBoundaryTail(optical, open));
    field.medium = vec4f(tau, optical.x, open.x, rho);
    field.below = optical.y;
  }
  if (w.y > 0.0 && w.x < 1.0) {
    field = lcBlendIrradiance(field, lcCachedIrradiance(en, h, true), w.y);
  }
  if (w.x > 0.0) {
    field = lcBlendIrradiance(field, lcCachedIrradiance(en, h, false), w.x);
  }
  return field;
}

// Unit-beam radiance. Split the residual between transmission through the
// lobe and reflection from droplets behind the illuminated face.
fn lcSolarTail(field: LcIrradiance, path: vec2f, beamT: f32, incidence: f32,
               flank: vec2f, backing: f32, resolved: f32, baseMix: f32,
               sunElev: f32) -> f32 {
  let column = field.medium.y + field.below;
  let weight = lcTailWeight(vec2f(beamT, exp(-min(2.0 * column, backing))));
  let depth = mix(vec2f(path.x, field.medium.y), vec2f(field.medium.x, column), baseMix);
  let through = vec2f(1.0) / (vec2f(1.0) + LC_DIFFUSION_K * depth);
  let shortOpen = exp(-path.y) * flank.x * flank.y;
  let flankOpen = mix(shortOpen, through.y * through.y, baseMix);
  let aperture = mix(flankOpen, 1.0, field.medium.z);
  let lowSunBase = smoothstep(0.05, 0.42, sunElev);
  let obliqueTransGate = mix(lowSunBase, 1.0, smoothstep(0.06, 0.40, beamT));
  let transmitted = mix(through.x, through.y, 0.44) * aperture * obliqueTransGate;
  // Cosine-weighted hemispheric mean path in the slab is twice its normal depth.
  let returnDepth = 2.0 * field.below + backing;
  let reflected = 1.0 - 1.0 / (1.0 + LC_DIFFUSION_K * returnDepth);
  let skin = 1.85 * LC_DIFFUSION_K * depth.x;
  let face = 1.0 / (1.0 + skin * skin);
  let reflectBoost = mix(1.24, 1.05, smoothstep(0.18, 0.56, sunElev))
                   + 0.26 * smoothstep(0.58, 0.86, sunElev);
  let budget = vec2f(transmitted, reflected * reflectBoost) * (incidence * MZ_INV_PI);
  let missing = weight * max(budget - vec2f(resolved), vec2f(0.0));
  return mix(missing.x, missing.y, face);
}

fn lcRadiance(p: vec3f, rho: f32, foot: f32, view: vec3f, sun: vec3f,
              phases: vec4f, sigma: f32) -> vec3f {
  let alt = lcHeightAt(p);
  let h = (alt - lc.cloudGeom.x) / lc.cloudGeom.y;
  let up = normalize(lc.localUp.xyz + p / (lc.planet.x + lc.camForward.w));
  let mu = dot(up, sun);
  let path = lcSolarPath(p, sun, rho, foot, min(18400.0, lcRoofDistance(alt, mu)), sigma);
  let tau = path.x;
  let field = lcIrradiance(p, h, up, rho, tau, sigma);
  let overburden = min(tau, min(field.medium.x, field.medium.y));
  let baseMix = 0.78 * smoothstep(-0.04, 0.22, -dot(view, lc.localUp.xyz))
              * (1.0 - smoothstep(0.22, 0.48, h))
              * smoothstep(1.8, 5.5, overburden);
  let shortWeight = 1.0 - baseMix;
  let flat = sun - up * mu;
  let axis = select(mzBasisRight(up), flat / max(length(flat), 1e-5), length(flat) > 1e-5);
  let side = cross(up, axis);

  // Replace just the unresolved portion of the boundary path. The two probes
  // follow low sky and the opposing, descending flank of the neighbouring lobe.
  let low = axis * 0.99015 + up * 0.14;
  let down = -0.72 * axis + 0.48 * side - 0.50 * up;
  let lengthM = min(78.0, 1.42 / sigma);
  let offset = 0.58 * lengthM;
  let tapFoot = max(foot, 3.0);
  let local = vec2f(lcMacroAt(p + low * offset, tapFoot), lcMacroAt(p + down * offset, tapFoot));
  let unresolved = sigma * lengthM * (vec2f(0.32 * rho) + 0.68 * local - vec2f(field.medium.a));
  let corrected = field.diffuse * exp(-shortWeight * clamp(unresolved, vec2f(-0.42), vec2f(0.95)));
  let boundary = corrected / max(1.0, corrected.x + corrected.y);

  // Use the optical openings for the angular distribution only. A cosine
  // hemisphere and each HG phase integrate to unity. Order one stays HG.
  let vertical = exp(-vec2f(field.medium.y, field.below));
  let lateral = exp(-sigma * lengthM * (vec2f(0.32 * rho) + 0.68 * local));
  let escape = up * (vertical.x - vertical.y) + axis * ((lateral.x - lateral.y) * shortWeight)
             + sun * (exp(-tau) - exp(-field.medium.x)) * (0.55 * shortWeight);
  let strength = length(escape);
  let cosine = max(0.0, dot(view, escape)) / max(0.0001, strength);
  let mixW = smoothstep(0.035, 0.48, strength) * vec3f(0.58, 0.79, 0.90);
  let phase = mix(phases.yzw, vec3f(cosine * MZ_INV_PI), mixW);
  let beamT = exp(-tau);
  let fold = (1.0 - beamT) * exp(-0.55 * tau) * (1.0 - smoothstep(0.48, 0.95, dot(view, sun)));
  let isDaySun = lc.sunDirLux.w > 0.0;
  let flux = select(lc.moonColor.rgb * vec3f(0.88, 0.95, 1.12) * lc.moonDirLux.w, lc.sunColor.rgb * lc.sunDirLux.w, isDaySun);
  let beam = lcSampleTransmittance(alt * 0.001, mu) * flux;
  let broad = smoothstep(18.0, 64.0, foot * lc.cloudGeom.z)
            * smoothstep(0.5, 3.0, field.medium.y + field.below);
  let isotropic = dot(field.solar, vec3f(MZ_INV_4PI));
  let lowOrders = mix(dot(field.solar, phase), isotropic, 0.72 * broad);
  let direct = phases.x * beamT * (1.0 - 0.12 * fold);
  let lowSun = 1.0 - smoothstep(0.10, 0.44, mu);
  let flankIncidence = mix(0.24, 0.56, smoothstep(0.14, 0.72, h)) * lowSun * (1.0 - 0.72 * baseMix);
  let tilt = (lateral.x - exp(-sigma * lengthM * rho)) * (1.0 - broad) * shortWeight;
  let incidence = saturate(max(mu, flankIncidence) + (1.0 - mu * mu) * 1.15 * tilt);
  let backing = mix(2.0 * 400.0 * sigma * (0.5 * (rho + local.y)),
                    (2.0 * 400.0 / lc.cloudGeom.y) * (field.medium.y + field.below), baseMix);
  let tail = lcSolarTail(field, path, beamT, incidence, lateral, backing, direct + lowOrders, baseMix, mu);
  let rimStrength = clamp(lc.localNorth.w, 0.0, 2.0);
  let rimWidth = clamp(lc.prevCloudMotion.w, 0.0, 2.0);
  var goldenRim = vec3f(0.0);
  if (rimStrength > 0.0001) {
    let cosBacklit = max(1e-6, dot(-view, sun));
    let cosFront = max(1e-6, dot(view, sun) + 0.25);
    let wLo = min(rimWidth, 1.0);
    let wHi = max(0.0, rimWidth - 1.0);
    let pWide = mix(8.5, 3.3, wLo) / mix(1.0, 1.50, wHi);
    let pMid = mix(18.0, 8.5, wLo) / mix(1.0, 1.42, wHi);
    let shoulderTau = mix(0.50, 0.24, wLo) * mix(1.0, 0.65, wHi);
    let rimLobe = (0.54 * min(rimWidth, 1.35)) * pow(cosBacklit, pWide)
                + 0.95 * pow(cosBacklit, pMid)
                + 1.40 * pow(cosBacklit, 20.0)
                + (0.14 * min(rimWidth, 1.35)) * pow(cosFront, 2.6);
    let sharpEdge = exp(-0.48 * tau) * (1.0 - exp(-3.1 * tau));
    let wideShoulder = exp(-shoulderTau * tau) * (1.0 - exp(-1.35 * tau));
    let rimBand = mix(0.70, 0.95, wLo) * sharpEdge + (0.58 * rimWidth) * wideShoulder;
    let goldenSun = (1.0 - smoothstep(0.12, 0.48, mu)) * smoothstep(0.01, 0.08, mu);
    let rimDistFade = smoothstep(120.0, 520.0, length(p));
    let goldenRimTint = vec3f(1.56, 0.76, 0.21);
    goldenRim = beam * goldenRimTint * (goldenSun * rimDistFade * rimLobe * rimBand * (0.68 * rimStrength));
  }
  let morningCalm = 1.0 - 0.14 * smoothstep(0.32, 0.56, mu) * (1.0 - smoothstep(0.66, 0.80, mu));
  let single = beam * direct * morningCalm + goldenRim;
  let shadowClean = mix(smoothstep(0.04, 0.38, mu), 1.0, smoothstep(0.03, 0.35, beamT));
  let multiple = beam * (lowOrders * mix(0.58, 1.0, shadowClean) + tail) * morningCalm;
  let rawSkyIrr = lcSampleSkyIrradiance(alt * 0.001, mu);
  let skyScale = mix(0.86, 0.78, smoothstep(0.45, 0.85, mu)) * morningCalm;
  let sky = rawSkyIrr * flux * (boundary.x * MZ_INV_PI * skyScale);

  let ground = p - alt * up;
  let z = lc.cloudGeom.x + 0.02 * lc.cloudGeom.y;
  let b = lc.planet.x * max(mu, 0.0);
  let c = z * (2.0 * lc.planet.x + z);
  let toBase = c / (sqrt(b * b + c) + b);
  let en = lcHorizontal(ground + sun * toBase);
  let weights = lcSampleFieldWeights(en);
  var shade = tau;
  if (weights.y > 0.0) {
    shade = mix(tau, lcSampleReadLight(en, 0.02, weights.x).x, weights.y);
  }
  let groundT = exp(-shade);
  let groundTail = lcBoundaryTail(vec2f(shade), vec2f(groundT)).x;
  let groundE = lcSampleSkyIrradiance(0.0, mu)
              + lcSampleTransmittance(0.0, mu) * (max(mu, 0.0) * (groundT + groundTail));
  let air = exp(-lcAtmExtinction(lcAtmDensity(alt * 0.0005)) * (alt * 0.001));
  let bounceNightScale = select(0.35, 1.0, isDaySun);
  let bounce = lc.groundAlbedo.rgb * groundE * flux * air * (boundary.y * lc.moonColor.w * MZ_INV_PI * bounceNightScale);
  var source = single + multiple + sky + bounce;
  if (lcProbe == 1u) { source = single; }
  if (lcProbe == 2u) { source = multiple; }
  if (lcProbe == 3u) { source = sky; }
  if (lcProbe == 4u) { source = bounce; }
  return source * lcAlbedo();
}

fn lcAerialBucket(bucket: vec4f, moment: f32, dir: vec3f, uv: vec2f) -> vec3f {
  return lcAerialBucketCore(bucket, moment, dir, uv, lcProbe >= 1u && lcProbe <= 4u);
}

fn lcFootprint(pixelM: f32, nominal: f32) -> f32 {
  return lcFootprintCore(pixelM, nominal, lcFilterScale);
}
