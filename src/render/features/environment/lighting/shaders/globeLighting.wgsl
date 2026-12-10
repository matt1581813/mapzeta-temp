// Exact accepted Cesium surface lighting body (Apache-2.0); only group0 becomes group1.

struct NaturalLightingUniforms {
  sunDirectionLux: vec4f,
  sunColor: vec4f,
  moonPositionLux: vec4f,
  moonColor: vec4f,
  normalScale: vec4f,
};
@group(1) @binding(0) var<uniform> naturalLighting: NaturalLightingUniforms;
fn applyNaturalLighting(reflectance: vec4f, normalWC: vec3f, positionWC: vec3f) -> vec4f {
  let normal = normalize(normalWC);
  let sunCosine = max(dot(normal, naturalLighting.sunDirectionLux.xyz), 0.0);
  // Ephemeris lighting carries a position; a parallel source carries a direction in the same lanes.
  let toMoon = select(naturalLighting.moonPositionLux.xyz - positionWC, naturalLighting.moonPositionLux.xyz, naturalLighting.moonColor.w > .5);
  let moonDirection = toMoon / max(length(toMoon), 1.0);
  let moonCosine = max(dot(normal, moonDirection), 0.0);
  let irradiance = naturalLighting.sunColor.rgb * (naturalLighting.sunDirectionLux.w * sunCosine)
    + naturalLighting.moonColor.rgb * (naturalLighting.moonPositionLux.w * moonCosine);
  // Lambert: reflectance * E * cosine / pi. Store pre-exposed L / 65536;
  // the same frame's display compensates the exposure without changing lux.
  return vec4f(reflectance.rgb * irradiance * (naturalLighting.normalScale.w / (65536.0 * 3.141592653589793)), reflectance.a);
}
