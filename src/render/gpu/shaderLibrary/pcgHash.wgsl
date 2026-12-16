// Shared PCG32 hash and deterministic unit/signed random helpers for WebGPU compute and vertex shaders.
fn pcgHash(v: u32) -> u32 {
  let state = v * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn hash01(seed: u32) -> f32 {
  return f32(pcgHash(seed) & 0xffffffu) / 16777215.0;
}

fn hashVec3Signed(seed: u32) -> vec3f {
  let h0 = hash01(seed);
  let h1 = hash01(seed ^ 0x9e3779b9u);
  let h2 = hash01(seed ^ 0x85ebca6bu);
  return vec3f(h0, h1, h2) * 2.0 - vec3f(1.0);
}
