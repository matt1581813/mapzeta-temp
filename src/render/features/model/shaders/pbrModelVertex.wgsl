// Ordinary textured PBR glTF vertex shader (High/Low double-precision relative-to-eye + Reverse-Z + Temporal velocity).
// Prepended with gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl.

struct PbrModelDrawUniforms {
  anchorHigh: vec4f,
  anchorLow: vec4f,
  mvp: mat4x4f,
  prevAnchorHigh: vec4f,
  prevAnchorLow: vec4f,
  prevMvp: mat4x4f,
  normalMat0: vec4f, // xyz: linearWorld col0, w: enuUp.x
  normalMat1: vec4f, // xyz: linearWorld col1, w: enuUp.y
  normalMat2: vec4f, // xyz: linearWorld col2, w: enuUp.z
  baseColorFactor: vec4f,
  pbrFactors: vec4f, // x: roughness, y: metallic, z: normalScale, w: hdrScale
  materialMeta: vec4u, // x: flags, y: ntcSlot, z: jpegTexId, w: frameSerial
}

struct PbrModelViewUniforms {
  relativeViewProjection: mat4x4f,
  cameraHigh: vec4f,
  cameraLow: vec4f,
  prevRelativeViewProjection: mat4x4f,
  prevCameraHigh: vec4f,
  prevCameraLow: vec4f,
  jitterParams: vec4f, // xy: currJitterUv, z: historyValid (0/1), w: stationary (0/1)
}

@group(0) @binding(0) var<uniform> drawU: PbrModelDrawUniforms;
@group(1) @binding(0) var<uniform> viewU: PbrModelViewUniforms;

struct PbrVertexInput {
  @location(0) position: vec3f,
  @location(1) uv: vec2f,
  @location(2) normal: vec3f,
  @location(3) tangent: vec4f,
}

struct PbrVertexOutput {
  @builtin(position) clipPosition: vec4f,
  @location(0) uv: vec2f,
  @location(1) worldNormal: vec3f,
  @location(2) worldTangent: vec4f,
  @location(3) relEyePos: vec3f,
  @location(4) currClip: vec4f,
  @location(5) prevClip: vec4f,
}

@vertex
fn vsPbrModel(input: PbrVertexInput) -> PbrVertexOutput {
  var outV: PbrVertexOutput;
  let relOrigin = translateHighLowRelativeToEye(
    drawU.anchorHigh.xyz,
    drawU.anchorLow.xyz,
    viewU.cameraHigh.xyz,
    viewU.cameraLow.xyz
  );
  let linearWorld =
    drawU.normalMat0.xyz * input.position.x +
    drawU.normalMat1.xyz * input.position.y +
    drawU.normalMat2.xyz * input.position.z;
  let relPos = relOrigin + linearWorld;
  let currClip = drawU.mvp * vec4f(input.position, 0.0) + viewU.relativeViewProjection * vec4f(relOrigin, 1.0);

  let prevRelOrigin = translateHighLowRelativeToEye(
    drawU.prevAnchorHigh.xyz,
    drawU.prevAnchorLow.xyz,
    viewU.prevCameraHigh.xyz,
    viewU.prevCameraLow.xyz
  );
  let prevClip =
    drawU.prevMvp * vec4f(input.position, 0.0) + viewU.prevRelativeViewProjection * vec4f(prevRelOrigin, 1.0);

  let wn =
    drawU.normalMat0.xyz * input.normal.x +
    drawU.normalMat1.xyz * input.normal.y +
    drawU.normalMat2.xyz * input.normal.z;
  let wt =
    drawU.normalMat0.xyz * input.tangent.x +
    drawU.normalMat1.xyz * input.tangent.y +
    drawU.normalMat2.xyz * input.tangent.z;

  outV.clipPosition = currClip;
  outV.uv = input.uv;
  outV.worldNormal = wn;
  outV.worldTangent = vec4f(wt, input.tangent.w);
  outV.relEyePos = relPos;
  outV.currClip = currClip;
  outV.prevClip = prevClip;
  return outV;
}
