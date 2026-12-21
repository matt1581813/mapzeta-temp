// Shared NVIDIA RTXNTC INT8 DP4a inference primitives (ported bit-exact from NVIDIA RTXNTC-Library Inference.hlsli).
// Uses WebGPU Core dot4I8Packed for 4-way int8 matrix-vector multiply with zero Tensor Core / CoopVec extensions.

const NTC_INPUT_SCALE: f32 = 127.5;
const NTC_HGELU_MAXVALUE: f32 = 3.0;
const NTC_HGELU_INVSTEP: f32 = 80.0;
const NTC_HGELU_BIAS: f32 = -113.0;

// Compile-time texel row offsets inside the interleaved rgba32uint MLP weight texture (592 texels/material).
const NTC_TEX_L0_BIAS: i32 = 0;
const NTC_TEX_L0_SCALE: i32 = 16;
const NTC_TEX_L0_WEIGHT: i32 = 32;

const NTC_TEX_L1_BIAS: i32 = 224;
const NTC_TEX_L1_SCALE: i32 = 236;
const NTC_TEX_L1_WEIGHT: i32 = 248;

const NTC_TEX_L2_BIAS: i32 = 440;
const NTC_TEX_L2_SCALE: i32 = 448;
const NTC_TEX_L2_WEIGHT: i32 = 456;

const NTC_TEX_L3_BIAS: i32 = 552;
const NTC_TEX_L3_SCALE: i32 = 556;
const NTC_TEX_L3_WEIGHT: i32 = 560;

fn ntcPackInt8x4(v: vec4i) -> u32 {
  return (bitcast<u32>(v.x) & 0xffu) |
    ((bitcast<u32>(v.y) & 0xffu) << 8u) |
    ((bitcast<u32>(v.z) & 0xffu) << 16u) |
    ((bitcast<u32>(v.w) & 0xffu) << 24u);
}

fn ntcHGELUClampQuantize(x: vec4f) -> u32 {
  let y = min(x, vec4f(NTC_HGELU_MAXVALUE)) * clamp(x * 0.333333 + vec4f(0.5), vec4f(0.0), vec4f(1.0));
  let q = vec4i(round(y * NTC_HGELU_INVSTEP) + vec4f(NTC_HGELU_BIAS));
  return ntcPackInt8x4(q);
}

fn ntcSrgbToLinearChannel(encoded: f32) -> f32 {
  let c = max(encoded, 0.0);
  return select(pow((c + 0.055) / 1.055, 2.4), c / 12.92, c <= 0.04045);
}

fn ntcSrgbToLinear(rgb: vec3f) -> vec3f {
  return vec3f(
    ntcSrgbToLinearChannel(rgb.r),
    ntcSrgbToLinearChannel(rgb.g),
    ntcSrgbToLinearChannel(rgb.b)
  );
}

fn ntcEvalPositionalWave(posf: vec2f) -> u32 {
  let enc = vec4f(
    fract(posf.x) * 2.0 - 1.0,
    fract(posf.y) * 2.0 - 1.0,
    fract(posf.x + 0.25) * 2.0 - 1.0,
    fract(posf.y + 0.25) * 2.0 - 1.0
  );
  return ntcPackInt8x4(vec4i(enc * NTC_INPUT_SCALE));
}

fn ntcPrepareInputsDualUv(
  latentTex: texture_2d_array<f32>,
  latentSampler: sampler,
  uv0: vec2f,
  uv1: vec2f,
  texel: vec2i,
  neuralMip: i32,
  latentBaseLayer: u32,
  latentLayerCount: u32,
  posScale: f32,
  posLod: f32
) -> array<u32, 12> {
  var inp: array<u32, 12>;
  let lod0 = f32(neuralMip);
  let lod1 = f32(neuralMip + 1);

  for (var layer: u32 = 0u; layer < 4u; layer = layer + 1u) {
    if (layer < latentLayerCount) {
      let arrayLayer = i32(latentBaseLayer + layer);
      let s0 = textureSampleLevel(latentTex, latentSampler, uv0, arrayLayer, lod0);
      inp[layer] = ntcPackInt8x4(vec4i(floor(s0 * 255.0 - vec4f(128.0))));
      let s1 = textureSampleLevel(latentTex, latentSampler, uv1, arrayLayer, lod1);
      inp[4u + layer] = ntcPackInt8x4(vec4i(floor(s1 * 255.0 - vec4f(128.0))));
    } else {
      inp[layer] = 0u;
      inp[4u + layer] = 0u;
    }
  }

  var posf = vec2f(texel) * posScale;
  inp[8] = ntcEvalPositionalWave(posf);
  posf *= 2.0;
  inp[9] = ntcEvalPositionalWave(posf);
  posf *= 2.0;
  inp[10] = ntcEvalPositionalWave(posf);

  let iLod = i32(posLod * NTC_INPUT_SCALE);
  inp[11] = ntcPackInt8x4(vec4i(iLod, iLod, 0, 0));
  return inp;
}

fn ntcPrepareInputs(
  latentTex: texture_2d_array<f32>,
  latentSampler: sampler,
  uv: vec2f,
  texel: vec2i,
  neuralMip: i32,
  latentBaseLayer: u32,
  latentLayerCount: u32,
  posScale: f32,
  posLod: f32
) -> array<u32, 12> {
  return ntcPrepareInputsDualUv(
    latentTex,
    latentSampler,
    uv,
    uv,
    texel,
    neuralMip,
    latentBaseLayer,
    latentLayerCount,
    posScale,
    posLod
  );
}

// Evaluates the full 4-layer NVIDIA NTC INT8 MLP (48 -> 64 -> 48 -> 32 -> 16) from an interleaved
// rgba32uint texture_2d<u32> (zero storage buffers) and returns the first 8 PBR output channels:
// [0..2]=Albedo sRGB, [3..5]=ARM linear, [6..7]=Normal XY linear.
struct NtcPbrSample {
  albedoSrgb: vec3f,
  arm: vec3f,
  normalXY: vec2f,
}

fn ntcEvaluatePbrFromWeightTexture(
  weightsTex: texture_2d<u32>,
  matRow: i32,
  inputs: array<u32, 12>
) -> NtcPbrSample {
  // Layer 0: 48 -> 64 (12 u32 -> 16 u32)
  var h0: array<u32, 16>;
  for (var g: i32 = 0; g < 16; g = g + 1) {
    var acc = bitcast<vec4i>(textureLoad(weightsTex, vec2i(NTC_TEX_L0_BIAS + g, matRow), 0));
    let wBase = NTC_TEX_L0_WEIGHT + g * 12;
    for (var r: i32 = 0; r < 12; r = r + 1) {
      let w = textureLoad(weightsTex, vec2i(wBase + r, matRow), 0);
      let x = inputs[r];
      acc.x += dot4I8Packed(x, w.x);
      acc.y += dot4I8Packed(x, w.y);
      acc.z += dot4I8Packed(x, w.z);
      acc.w += dot4I8Packed(x, w.w);
    }
    let sc = bitcast<vec4f>(textureLoad(weightsTex, vec2i(NTC_TEX_L0_SCALE + g, matRow), 0));
    h0[g] = ntcHGELUClampQuantize(vec4f(acc) * sc);
  }

  // Layer 1: 64 -> 48 (16 u32 -> 12 u32)
  var h1: array<u32, 12>;
  for (var g: i32 = 0; g < 12; g = g + 1) {
    var acc = bitcast<vec4i>(textureLoad(weightsTex, vec2i(NTC_TEX_L1_BIAS + g, matRow), 0));
    let wBase = NTC_TEX_L1_WEIGHT + g * 16;
    for (var r: i32 = 0; r < 16; r = r + 1) {
      let w = textureLoad(weightsTex, vec2i(wBase + r, matRow), 0);
      let x = h0[r];
      acc.x += dot4I8Packed(x, w.x);
      acc.y += dot4I8Packed(x, w.y);
      acc.z += dot4I8Packed(x, w.z);
      acc.w += dot4I8Packed(x, w.w);
    }
    let sc = bitcast<vec4f>(textureLoad(weightsTex, vec2i(NTC_TEX_L1_SCALE + g, matRow), 0));
    h1[g] = ntcHGELUClampQuantize(vec4f(acc) * sc);
  }

  // Layer 2: 48 -> 32 (12 u32 -> 8 u32)
  var h2: array<u32, 8>;
  for (var g: i32 = 0; g < 8; g = g + 1) {
    var acc = bitcast<vec4i>(textureLoad(weightsTex, vec2i(NTC_TEX_L2_BIAS + g, matRow), 0));
    let wBase = NTC_TEX_L2_WEIGHT + g * 12;
    for (var r: i32 = 0; r < 12; r = r + 1) {
      let w = textureLoad(weightsTex, vec2i(wBase + r, matRow), 0);
      let x = h1[r];
      acc.x += dot4I8Packed(x, w.x);
      acc.y += dot4I8Packed(x, w.y);
      acc.z += dot4I8Packed(x, w.z);
      acc.w += dot4I8Packed(x, w.w);
    }
    let sc = bitcast<vec4f>(textureLoad(weightsTex, vec2i(NTC_TEX_L2_SCALE + g, matRow), 0));
    h2[g] = ntcHGELUClampQuantize(vec4f(acc) * sc);
  }

  // Layer 3 (Output): 32 -> 8 active PBR channels (g=0..1, skipping unused channels 8..15!)
  var out0 = vec4f(0.0);
  var out1 = vec4f(0.0);
  for (var g: i32 = 0; g < 2; g = g + 1) {
    var acc = bitcast<vec4i>(textureLoad(weightsTex, vec2i(NTC_TEX_L3_BIAS + g, matRow), 0));
    let wBase = NTC_TEX_L3_WEIGHT + g * 8;
    for (var r: i32 = 0; r < 8; r = r + 1) {
      let w = textureLoad(weightsTex, vec2i(wBase + r, matRow), 0);
      let x = h2[r];
      acc.x += dot4I8Packed(x, w.x);
      acc.y += dot4I8Packed(x, w.y);
      acc.z += dot4I8Packed(x, w.z);
      acc.w += dot4I8Packed(x, w.w);
    }
    let sc = bitcast<vec4f>(textureLoad(weightsTex, vec2i(NTC_TEX_L3_SCALE + g, matRow), 0));
    let val = vec4f(acc) * sc;
    if (g == 0) {
      out0 = val;
    } else {
      out1 = val;
    }
  }

  return NtcPbrSample(
    clamp(out0.xyz, vec3f(0.0), vec3f(1.0)),
    clamp(vec3f(out0.w, out1.x, out1.y), vec3f(0.0), vec3f(1.0)),
    clamp(vec2f(out1.z, out1.w), vec2f(0.0), vec2f(1.0))
  );
}
