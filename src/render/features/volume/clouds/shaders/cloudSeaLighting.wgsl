struct CloudSeaLightingUniforms {
  sunLocalAndDensity: vec4f,
  voxelUvStep: vec4f,
  opticalAndSdf: vec4f, // sun/sky extinction, minimum SDF, SDF range (metres)
  gridAndScale: vec4f,  // modeling dimensions, observer cosine latitude
}
@group(0) @binding(0) var<uniform> cloudSeaLightParams: CloudSeaLightingUniforms;
@group(0) @binding(1) var cloudSeaLightModeling: texture_3d<f32>;
@group(0) @binding(2) var cloudSeaLightSampler: sampler;
@group(0) @binding(3) var cloudSeaLightOut: texture_storage_3d<rgba16float, write>;

fn macroDensity(model: vec3f) -> f32 {
  let b = clamp(model.b, 0.0, 1.0);
  let b2 = b * b;
  let b4 = b2 * b2;
  let mass = b4 * max(model.r, 0.0);
  if (mass <= 1e-10) {
    return 0.0;
  }
  return pow(mass, 0.3 + 0.3 * b4);
}

fn sdfMetres(encoded: f32) -> f32 {
  return cloudSeaLightParams.opticalAndSdf.z + encoded * cloudSeaLightParams.opticalAndSdf.w;
}

fn opticalThickness(start: vec3f, delta: vec3f, maxSteps: u32) -> f32 {
  var distance = 0.0;
  var depth = 0.0;
  let halfVoxel = 0.5 / max(length(delta * cloudSeaLightParams.gridAndScale.xyz), 1e-8);
  for (var i = 0u; i < maxSteps; i++) {
    let uvw = start + distance * delta;
    if (uvw.z < 0.0 || uvw.z > 1.0) { break; }
    let model = textureSampleLevel(cloudSeaLightModeling, cloudSeaLightSampler, uvw, 0.0);
    let clearance = sdfMetres(model.a) * cloudSeaLightParams.gridAndScale.w;
    let step = min(340.0, halfVoxel + distance * 0.055);
    if (clearance > step) {
      distance += clearance * 0.95;
    } else {
      let sampleAt = uvw + 0.5 * step * delta;
      let midpoint = textureSampleLevel(cloudSeaLightModeling, cloudSeaLightSampler, sampleAt, 0.0);
      depth += macroDensity(midpoint.rgb) * step;
      distance += step;
    }
  }
  return depth * cloudSeaLightParams.sunLocalAndDensity.w;
}

@compute @workgroup_size(4, 4, 4)
fn cloudSeaLightingMain(@builtin(global_invocation_id) gid: vec3u) {
  let uvw = (vec3f(gid) + 0.5) / vec3f(256, 256, 32);
  let model = textureSampleLevel(cloudSeaLightModeling, cloudSeaLightSampler, uvw, 0.0);
  let sdf = sdfMetres(model.a);
  if (sdf * cloudSeaLightParams.gridAndScale.w > 180.0) {
    textureStore(cloudSeaLightOut, gid, vec4f(0, 0, 0, 1));
    return;
  }
  let sunStep = cloudSeaLightParams.sunLocalAndDensity.xyz * cloudSeaLightParams.voxelUvStep.xyz;
  let skyStep = vec3f(0, 0, cloudSeaLightParams.voxelUvStep.z);
  let solar = opticalThickness(uvw, sunStep, 192u) * cloudSeaLightParams.opticalAndSdf.x;
  let zenith = opticalThickness(uvw, skyStep, 96u) * cloudSeaLightParams.opticalAndSdf.y;
  let ground = opticalThickness(uvw, -skyStep, 96u) * cloudSeaLightParams.opticalAndSdf.y;
  textureStore(cloudSeaLightOut, gid, vec4f(solar, zenith, ground, clamp(1.0 + sdf/260.0, 0.0, 1.0)));
}
