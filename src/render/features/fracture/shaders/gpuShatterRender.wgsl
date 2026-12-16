// Single-drawIndirect GPU instanced sharp glass shard rasterizer feeding NativeGlassOit.
// Prepended with translateHighLowRelativeToEye.wgsl. Fragment entry reuses nativeGlassCollect.wgsl (collectNaniteCluster).

struct GpuShatterRenderFrame {
  relativeVP: mat4x4f,
  camHigh: vec4f,
  camLow: vec4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
  // xyz: basisEast, w: hdrScale
  basisEastHdr: vec4f,
  // xyz: basisNorth, w: reserved
  basisNorthPad: vec4f,
  // xyz: basisUp, w: reserved
  basisUpPad: vec4f,
}

struct GpuShatterTemplateVert {
  // xyz: unit local position in [-0.5, 0.5], w: surfaceKind (0=exterior face, 1=crystalline beveled cut edge)
  posKind: vec4f,
  // xyz: unit local normal, w: >0.5 marks degenerate padding triangle
  normDegenerate: vec4f,
}

struct GpuShatterShardView {
  posState: vec4f,
  velSleep: vec4f,
  quat: vec4f,
  angVelMeta: vec4f,
  scaleTint: vec4f,
}

@group(0) @binding(0) var<uniform> gsFrame: GpuShatterRenderFrame;
@group(0) @binding(1) var<storage, read> gsTemplateVerts: array<GpuShatterTemplateVert>;
@group(0) @binding(2) var<storage, read> gsShards: array<GpuShatterShardView>;
@group(0) @binding(3) var<storage, read> gsVisibleIds: array<u32>;

struct GpuShatterVertOut {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) dynamicFlag: f32,
}

fn gsRotateByQuat(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

@vertex
fn vsGpuShatterGlass(
  @builtin(vertex_index) vid: u32,
  @builtin(instance_index) inst: u32
) -> GpuShatterVertOut {
  var outVert: GpuShatterVertOut;
  let shardIdx = gsVisibleIds[inst];
  let shard = gsShards[shardIdx];
  if (shard.posState.w < 0.5) {
    outVert.position = vec4f(2.0, 0.0, 0.0, 1.0);
    outVert.color = vec4f(0.0);
    outVert.dynamicFlag = 0.0;
    return outVert;
  }

  let packedMeta = bitcast<u32>(shard.angVelMeta.w);
  let tmplId = (packedMeta & 0xffu) % 10u;
  let tv = gsTemplateVerts[tmplId * 60u + vid];
  if (tv.normDegenerate.w > 0.5) {
    outVert.position = vec4f(2.0, 0.0, 0.0, 1.0);
    outVert.color = vec4f(0.0);
    outVert.dynamicFlag = 0.0;
    return outVert;
  }

  let scaledLocal = tv.posKind.xyz * shard.scaleTint.xyz;
  let rotatedEnu = gsRotateByQuat(shard.quat, scaledLocal);
  let posEnu = shard.posState.xyz + rotatedEnu;
  let normEnu = gsRotateByQuat(shard.quat, tv.normDegenerate.xyz);

  let east = gsFrame.basisEastHdr.xyz;
  let north = gsFrame.basisNorthPad.xyz;
  let up = gsFrame.basisUpPad.xyz;
  let worldOffset = east * posEnu.x + north * posEnu.y + up * posEnu.z;
  let worldNormRaw = east * normEnu.x + north * normEnu.y + up * normEnu.z;
  let nLen = length(worldNormRaw);
  let worldNorm = select(vec3f(0.0, 0.0, 1.0), worldNormRaw / nLen, nLen > 1e-5);

  let relOrigin = translateHighLowRelativeToEye(
    gsFrame.anchorHigh.xyz,
    gsFrame.anchorLow.xyz,
    gsFrame.camHigh.xyz,
    gsFrame.camLow.xyz
  );
  outVert.position = gsFrame.relativeVP * vec4f(relOrigin + worldOffset, 1.0);

  // Match China Zun Low-E architectural curtain-wall glass + sparkling fractured crystal edge.
  let tintVar = 0.86 + 0.28 * shard.scaleTint.w;
  let baseRgb = vec3f(0.42, 0.66, 0.84) * tintVar;
  let baseAlpha = 0.44 + 0.14 * shard.scaleTint.w;
  let sunDir = normalize(vec3f(0.56, 0.38, 0.73));
  let viewProxy = normalize(vec3f(0.42, 0.42, 0.32));
  let halfVec = normalize(sunDir + viewProxy);
  let glint = pow(max(abs(dot(worldNorm, halfVec)), 0.0), 34.0);
  let fresnel = 0.24 + 0.54 * pow(1.0 - abs(clamp(dot(worldNorm, viewProxy), -1.0, 1.0)), 2.3);
  let hdrScale = gsFrame.basisEastHdr.w;

  if (tv.posKind.w > 0.5) {
    // Crisp crystalline beveled cut edge catches bright sun highlights as shards tumble.
    let edgeRgb = baseRgb * (1.12 + 0.4 * glint) + vec3f(0.62, 0.84, 1.0) * (0.34 + 0.48 * glint);
    outVert.color = vec4f(edgeRgb * hdrScale, min(0.9, baseAlpha + 0.24));
  } else {
    let skyGrad = mix(
      vec3f(0.18, 0.35, 0.52),
      vec3f(0.5, 0.74, 0.94),
      clamp(0.45 + 0.45 * worldNorm.z, 0.0, 1.0)
    );
    let faceRgb = baseRgb * (0.74 + 0.34 * max(abs(dot(worldNorm, sunDir)), 0.0)) +
      skyGrad * (fresnel * 0.52) +
      vec3f(1.0, 0.99, 0.95) * (glint * 0.68);
    outVert.color = vec4f(faceRgb * hdrScale, clamp(baseAlpha + fresnel * 0.16, 0.0, 0.92));
  }
  // Airborne shards write negative Reverse-Z depth (zero TAA ghosting); settled ground shards keep stationary TAA.
  outVert.dynamicFlag = select(0.0, 1.0, shard.posState.w < 1.5);
  return outVert;
}
