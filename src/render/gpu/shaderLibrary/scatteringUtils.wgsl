// Pure uniform-free math, color, scattering phase, basis, and procedural noise helpers
// shared across volume, atmosphere, and post-process WGSL modules.

const MZ_PI: f32 = 3.141592653589793;
const MZ_INV_PI: f32 = 0.3183098861837907;
const MZ_INV_4PI: f32 = 0.07957747154594767;
const MZ_LUMA_WEIGHTS: vec3f = vec3f(0.2126, 0.7152, 0.0722);

// Linear Rec.709 / sRGB relative luminance.
fn mzLuma(c: vec3f) -> f32 {
  return dot(c, MZ_LUMA_WEIGHTS);
}

// IEC 61966-2-1 linear RGB to sRGB transfer function.
fn mzLinearToSrgb(c: vec3f) -> vec3f {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3f(0.0)), vec3f(1.0 / 2.4)) - 0.055;
  return select(lo, hi, c > vec3f(0.0031308));
}

// Clamped linear remap from [lo, hi] to [0, 1].
fn mzRemap(val: f32, lo: f32, hi: f32) -> f32 {
  return clamp((val - lo) / max(1e-5, hi - lo), 0.0, 1.0);
}

// Half-texel inset mapping for clamp-to-edge 2D lookup tables.
fn mzHalfTexelUv2(uv: vec2f, dims: vec2f) -> vec2f {
  return (clamp(uv, vec2f(0.0), vec2f(1.0)) * (dims - vec2f(1.0)) + vec2f(0.5)) / dims;
}

// Half-texel inset mapping for clamp-to-edge 3D lookup tables.
fn mzHalfTexelUv3(uvw: vec3f, dims: vec3f) -> vec3f {
  return (clamp(uvw, vec3f(0.0), vec3f(1.0)) * (dims - vec3f(1.0)) + vec3f(0.5)) / dims;
}

// Exposure-normalized Karis/Reinhard reversible perceptual transform for temporal & spatial cloud filtering.
fn mzToPerceptual(c: vec4f, gain: f32) -> vec4f {
  let e = max(c.rgb, vec3f(0.0)) * gain;
  let l = mzLuma(e);
  return vec4f(e / (1.0 + l), clamp(c.a, 0.0, 1.0));
}

fn mzFromPerceptual(p: vec4f, invGain: f32) -> vec4f {
  let pr = max(p.rgb, vec3f(0.0));
  let l = min(0.99985, mzLuma(pr));
  let e = pr / max(1.5e-4, 1.0 - l);
  return vec4f(min(e * invGain, vec3f(60000.0)), clamp(p.a, 0.0, 1.0));
}

// Normalized Rayleigh molecular scattering phase function.
fn mzRayleighPhase(cosTheta: f32) -> f32 {
  return 3.0 * (1.0 + cosTheta * cosTheta) / (16.0 * MZ_PI);
}

// Normalized Henyey-Greenstein phase function.
fn mzHenyeyGreensteinPhase(g: f32, cosTheta: f32) -> f32 {
  let gg = g * g;
  let denom = max(1e-6, 1.0 + gg - 2.0 * g * cosTheta);
  return MZ_INV_4PI * (1.0 - gg) / (denom * sqrt(denom));
}

// Normalized Cornette-Shanks Mie aerosol scattering phase function.
fn mzCornetteShanksPhase(g: f32, cosTheta: f32) -> f32 {
  let gg = g * g;
  return 3.0 * (1.0 - gg) * (1.0 + cosTheta * cosTheta) /
    (8.0 * MZ_PI * (2.0 + gg) * pow(max(1.0 + gg - 2.0 * g * cosTheta, 1e-6), 1.5));
}

// Normalized Draine phase function for liquid cloud droplet Mie forward scattering.
fn mzDrainePhase(cosTheta: f32, g: f32, alpha: f32) -> f32 {
  let gg = g * g;
  let denom = max(1e-6, 1.0 + gg - 2.0 * g * cosTheta);
  return (1.0 - gg) * (1.0 + alpha * cosTheta * cosTheta) /
    (4.0 * (1.0 + alpha * (2.0 * gg + 1.0) / 3.0) * MZ_PI * denom * sqrt(denom));
}

// Orthonormal tangent right axis perpendicular to unit vector `d`.
fn mzBasisRight(d: vec3f) -> vec3f {
  let refAxis = select(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), abs(d.x) > 0.8);
  return normalize(cross(d, refAxis));
}

// High-sharpness normalized triplanar blend weights with dead-zone pruning.
fn mzTriplanarWeights(n: vec3f) -> vec3f {
  let a = abs(n);
  let p = a * a * a * a;
  let q = max(p * p - vec3f(0.015), vec3f(0.0));
  return q / max(1e-6, q.x + q.y + q.z);
}

// Rotate 2D vector `v` by precomputed `(cosTheta, sinTheta)`.
fn mzRotate2(v: vec2f, cs: vec2f) -> vec2f {
  return vec2f(v.x * cs.x - v.y * cs.y, v.x * cs.y + v.y * cs.x);
}

// Branchless C1-continuous, strictly 1-periodic smooth wave in [0, 1] without SFU trigonometry.
fn mzSmoothWave(x: f32) -> f32 {
  let f = abs(fract(x) * 2.0 - 1.0);
  return f * f * (3.0 - 2.0 * f);
}

// C1-continuous polynomial smooth maximum.
fn mzSmoothMax(a: f32, b: f32, k: f32) -> f32 {
  let h = max(k - abs(a - b), 0.0) / max(1e-4, k);
  return max(a, b) + h * h * k * 0.25;
}

// Scalar 3D lattice hash and Hermite value noise / 4-octave FBM in [0, 1].
fn mzHash31(p: vec3f) -> f32 {
  let q = fract(p * vec3f(0.1031, 0.1030, 0.0973));
  let d = dot(q, q.yzx + vec3f(33.33));
  return fract((q.x + q.y) * q.z + d);
}

fn mzValueNoise3(p: vec3f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (vec3f(3.0) - 2.0 * f);
  let n000 = mzHash31(i + vec3f(0.0, 0.0, 0.0));
  let n100 = mzHash31(i + vec3f(1.0, 0.0, 0.0));
  let n010 = mzHash31(i + vec3f(0.0, 1.0, 0.0));
  let n110 = mzHash31(i + vec3f(1.0, 1.0, 0.0));
  let n001 = mzHash31(i + vec3f(0.0, 0.0, 1.0));
  let n101 = mzHash31(i + vec3f(1.0, 0.0, 1.0));
  let n011 = mzHash31(i + vec3f(0.0, 1.0, 1.0));
  let n111 = mzHash31(i + vec3f(1.0, 1.0, 1.0));
  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
}

fn mzFbm3(p: vec3f) -> f32 {
  var v = 0.0;
  var a = 0.52;
  var q = p;
  for (var i = 0u; i < 4u; i++) {
    v += a * mzValueNoise3(q);
    q = q * 2.07 + vec3f(13.7, -7.3, 5.1);
    a *= 0.5;
  }
  return v;
}
