// NVIDIA RTXNTC Inference-on-Load WGSL compute tile decoder (ported from RTXNTC-Library DecompressINT8.hlsl).
// Prepended with common/naniteNtcInference.wgsl.
// Decodes a rectangular tile (up to 512x512) of any color mip into 3 rgba8unorm scratch textures
// (Albedo sRGB bytes, ARM linear, Normal XY linear) using workgroup-shared MLP weights + dot4I8Packed.

struct NtcDecodeParams {
  // x: srcLeft, y: srcTop, z: tileWidth, w: tileHeight
  tileRect: vec4i,
  // x: mipWidth, y: mipHeight, z: neuralMip, w: latentLayerCount
  imageAndMip: vec4i,
  // x: positionScale, y: positionLod, z: ditherScale (0 or 1/255), w: unused
  positionParams: vec4f,
  // x: weightL0, y: weightL1, z: weightL2, w: weightL3 (in u32 words)
  weightWords: vec4u,
  // x: scaleL0, y: scaleL1, z: scaleL2, w: scaleL3 (in u32 words)
  scaleWords: vec4u,
  // x: biasL0, y: biasL1, z: biasL2, w: biasL3 (in u32 words)
  biasWords: vec4u,
  // x: latentBaseLayer, y: albedoFirstCh, z: armFirstCh, w: normalFirstCh
  channelLayout: vec4u,
  // Local SVT patch UV mapping (x > 0 enables patch mode): uv = (vec2f(pixelPos) + 0.5) * xy + zw.
  patchScaleOffset0: vec4f,
  patchScaleOffset1: vec4f,
}

@group(0) @binding(0) var<uniform> params: NtcDecodeParams;
@group(0) @binding(1) var ntcLatents: texture_2d_array<f32>;
@group(0) @binding(2) var ntcLatentSampler: sampler;
@group(0) @binding(3) var<storage, read> ntcWeights: array<u32>;
@group(0) @binding(4) var dstAlbedo: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(5) var dstArm: texture_storage_2d<rgba8unorm, write>;
@group(0) @binding(6) var dstNormal: texture_storage_2d<rgba8unorm, write>;

var<workgroup> wgScale: array<vec4f, 16>;
var<workgroup> wgBias: array<vec4i, 16>;
var<workgroup> wgMatrix: array<u32, 768>;

fn preloadLayer(
  wOffset: u32,
  sOffset: u32,
  bOffset: u32,
  in4: u32,
  outCh: u32,
  linearTid: u32
) {
  workgroupBarrier();
  let out4 = outCh >> 2u;
  if (linearTid < out4) {
    let base = linearTid * 4u;
    wgScale[linearTid] = vec4f(
      bitcast<f32>(ntcWeights[sOffset + base + 0u]),
      bitcast<f32>(ntcWeights[sOffset + base + 1u]),
      bitcast<f32>(ntcWeights[sOffset + base + 2u]),
      bitcast<f32>(ntcWeights[sOffset + base + 3u])
    );
    wgBias[linearTid] = vec4i(
      bitcast<i32>(ntcWeights[bOffset + base + 0u]),
      bitcast<i32>(ntcWeights[bOffset + base + 1u]),
      bitcast<i32>(ntcWeights[bOffset + base + 2u]),
      bitcast<i32>(ntcWeights[bOffset + base + 3u])
    );
  }
  let totalWords = outCh * in4;
  var idx = linearTid;
  while (idx < totalWords) {
    wgMatrix[idx] = ntcWeights[wOffset + idx];
    idx += 64u;
  }
  workgroupBarrier();
}

@compute @workgroup_size(8, 8, 1)
fn decodeNtcTile(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  let linearTid = lid.x + lid.y * 8u;
  let localPos = vec2i(gid.xy);
  let pixelPos = localPos + params.tileRect.xy;
  let wrapCoords = params.positionParams.w > 0.5;
  let inBounds =
    localPos.x < params.tileRect.z &&
    localPos.y < params.tileRect.w &&
    (wrapCoords || (pixelPos.x < params.imageAndMip.x && pixelPos.y < params.imageAndMip.y));

  let wrappedPos = ((pixelPos % params.imageAndMip.xy) + params.imageAndMip.xy) % params.imageAndMip.xy;
  let clampedPos = select(
    clamp(pixelPos, vec2i(0), params.imageAndMip.xy - vec2i(1)),
    wrappedPos,
    wrapCoords
  );
  let uv = (vec2f(clampedPos) + vec2f(0.5)) / vec2f(params.imageAndMip.xy);
  let isPatch = params.patchScaleOffset0.x > 0.0;
  let pixelCenter = vec2f(pixelPos) + vec2f(0.5);
  let uv0 = select(uv, pixelCenter * params.patchScaleOffset0.xy + params.patchScaleOffset0.zw, isPatch);
  let uv1 = select(uv, pixelCenter * params.patchScaleOffset1.xy + params.patchScaleOffset1.zw, isPatch);

  let inputs = ntcPrepareInputsDualUv(
    ntcLatents,
    ntcLatentSampler,
    uv0,
    uv1,
    clampedPos,
    params.imageAndMip.z,
    params.channelLayout.x,
    u32(params.imageAndMip.w),
    params.positionParams.x,
    params.positionParams.y
  );

  // Layer 0: 48 -> 64
  preloadLayer(params.weightWords.x, params.scaleWords.x, params.biasWords.x, 12u, 64u, linearTid);
  var h0: array<u32, 16>;
  for (var g: u32 = 0u; g < 16u; g = g + 1u) {
    var acc = wgBias[g];
    let c0 = (g * 4u + 0u) * 12u;
    let c1 = (g * 4u + 1u) * 12u;
    let c2 = (g * 4u + 2u) * 12u;
    let c3 = (g * 4u + 3u) * 12u;
    for (var r: u32 = 0u; r < 12u; r = r + 1u) {
      let x = inputs[r];
      acc.x += dot4I8Packed(x, wgMatrix[c0 + r]);
      acc.y += dot4I8Packed(x, wgMatrix[c1 + r]);
      acc.z += dot4I8Packed(x, wgMatrix[c2 + r]);
      acc.w += dot4I8Packed(x, wgMatrix[c3 + r]);
    }
    h0[g] = ntcHGELUClampQuantize(vec4f(acc) * wgScale[g]);
  }

  // Layer 1: 64 -> 48
  preloadLayer(params.weightWords.y, params.scaleWords.y, params.biasWords.y, 16u, 48u, linearTid);
  var h1: array<u32, 12>;
  for (var g: u32 = 0u; g < 12u; g = g + 1u) {
    var acc = wgBias[g];
    let c0 = (g * 4u + 0u) * 16u;
    let c1 = (g * 4u + 1u) * 16u;
    let c2 = (g * 4u + 2u) * 16u;
    let c3 = (g * 4u + 3u) * 16u;
    for (var r: u32 = 0u; r < 16u; r = r + 1u) {
      let x = h0[r];
      acc.x += dot4I8Packed(x, wgMatrix[c0 + r]);
      acc.y += dot4I8Packed(x, wgMatrix[c1 + r]);
      acc.z += dot4I8Packed(x, wgMatrix[c2 + r]);
      acc.w += dot4I8Packed(x, wgMatrix[c3 + r]);
    }
    h1[g] = ntcHGELUClampQuantize(vec4f(acc) * wgScale[g]);
  }

  // Layer 2: 48 -> 32
  preloadLayer(params.weightWords.z, params.scaleWords.z, params.biasWords.z, 12u, 32u, linearTid);
  var h2: array<u32, 8>;
  for (var g: u32 = 0u; g < 8u; g = g + 1u) {
    var acc = wgBias[g];
    let c0 = (g * 4u + 0u) * 12u;
    let c1 = (g * 4u + 1u) * 12u;
    let c2 = (g * 4u + 2u) * 12u;
    let c3 = (g * 4u + 3u) * 12u;
    for (var r: u32 = 0u; r < 12u; r = r + 1u) {
      let x = h1[r];
      acc.x += dot4I8Packed(x, wgMatrix[c0 + r]);
      acc.y += dot4I8Packed(x, wgMatrix[c1 + r]);
      acc.z += dot4I8Packed(x, wgMatrix[c2 + r]);
      acc.w += dot4I8Packed(x, wgMatrix[c3 + r]);
    }
    h2[g] = ntcHGELUClampQuantize(vec4f(acc) * wgScale[g]);
  }

  // Layer 3 (Output): 32 -> 16
  preloadLayer(params.weightWords.w, params.scaleWords.w, params.biasWords.w, 8u, 16u, linearTid);
  var outCh: array<f32, 16>;
  for (var g: u32 = 0u; g < 4u; g = g + 1u) {
    var acc = wgBias[g];
    let c0 = (g * 4u + 0u) * 8u;
    let c1 = (g * 4u + 1u) * 8u;
    let c2 = (g * 4u + 2u) * 8u;
    let c3 = (g * 4u + 3u) * 8u;
    for (var r: u32 = 0u; r < 8u; r = r + 1u) {
      let x = h2[r];
      acc.x += dot4I8Packed(x, wgMatrix[c0 + r]);
      acc.y += dot4I8Packed(x, wgMatrix[c1 + r]);
      acc.z += dot4I8Packed(x, wgMatrix[c2 + r]);
      acc.w += dot4I8Packed(x, wgMatrix[c3 + r]);
    }
    let res = vec4f(acc) * wgScale[g];
    outCh[g * 4u + 0u] = res.x;
    outCh[g * 4u + 1u] = res.y;
    outCh[g * 4u + 2u] = res.z;
    outCh[g * 4u + 3u] = res.w;
  }

  if (!inBounds) {
    return;
  }

  let a0 = min(params.channelLayout.y, 13u);
  let m0 = min(params.channelLayout.z, 13u);
  let n0 = min(params.channelLayout.w, 14u);

  let alb = clamp(vec3f(outCh[a0], outCh[a0 + 1u], outCh[a0 + 2u]), vec3f(0.0), vec3f(1.0));
  let arm = clamp(vec3f(outCh[m0], outCh[m0 + 1u], outCh[m0 + 2u]), vec3f(0.0), vec3f(1.0));
  let nx = clamp(outCh[n0], 0.0, 1.0);
  let ny = clamp(outCh[n0 + 1u], 0.0, 1.0);
  let fnx = nx * 2.0 - 1.0;
  let fny = ny * 2.0 - 1.0;
  let nz = sqrt(max(0.0, 1.0 - fnx * fnx - fny * fny)) * 0.5 + 0.5;

  textureStore(dstAlbedo, localPos, vec4f(alb, 1.0));
  textureStore(dstArm, localPos, vec4f(arm, 1.0));
  textureStore(dstNormal, localPos, vec4f(nx, ny, nz, 1.0));
}
