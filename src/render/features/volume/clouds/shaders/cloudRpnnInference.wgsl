// Offline 64-bounce Adjoint Monte Carlo Radiance-Predicting Neural Network (RPNN)
// for MapZeta volumetric clouds (12 -> 16 -> 16 -> 3, INT8 WebGPU Core dot4I8Packed).
// Fully unrolled immediate operands: zero local stack arrays, zero texture fetches, 4 u32 registers.

const LC_RPNN_EPS_SUN: f32 = 4.00000000e-04;
const LC_RPNN_LOG_MIN_SUN: f32 = -7.82404601;
const LC_RPNN_LOG_MAX_SUN: f32 = -0.16204845;

fn lcRpnnPackI8x4(v: vec4f) -> u32 {
  let q = clamp(vec4i(round(v * 127.0)), vec4i(-127), vec4i(127));
  return (bitcast<u32>(q.x) & 0xffu) |
         ((bitcast<u32>(q.y) & 0xffu) << 8u) |
         ((bitcast<u32>(q.z) & 0xffu) << 16u) |
         ((bitcast<u32>(q.w) & 0xffu) << 24u);
}

fn lcRpnnActQuant(z: vec4f) -> u32 {
  let y = min(z, vec4f(3.0)) * clamp(z * 0.33333334 + vec4f(0.5), vec4f(0.0), vec4f(1.0));
  let q = clamp(vec4i(round(y * 80.0 - vec4f(113.0))), vec4i(-128), vec4i(127));
  return (bitcast<u32>(q.x) & 0xffu) |
         ((bitcast<u32>(q.y) & 0xffu) << 8u) |
         ((bitcast<u32>(q.z) & 0xffu) << 16u) |
         ((bitcast<u32>(q.w) & 0xffu) << 24u);
}

// Evaluates 64-bounce MC multiple-scattering transport (T_ms_sun [sr^-1], E_ms_sky, E_ms_gnd).
fn lcEvalCloudRpnn(
  f0: vec4f,
  f1: vec4f,
  f2: vec4f
) -> vec3f {
  let x0 = lcRpnnPackI8x4(f0);
  let x1 = lcRpnnPackI8x4(f1);
  let x2 = lcRpnnPackI8x4(f2);

  let a0_0 = vec4i(-645, 9452, 950, -2240) + vec4i(dot4I8Packed(x0, 0x20ee3b00u), dot4I8Packed(x0, 0xfab57f5au), dot4I8Packed(x0, 0xb6e699f3u), dot4I8Packed(x0, 0xfd0d1605u)) + vec4i(dot4I8Packed(x1, 0xd0f55181u), dot4I8Packed(x1, 0x2704ecf8u), dot4I8Packed(x1, 0x8105fff3u), dot4I8Packed(x1, 0xf402eb18u)) + vec4i(dot4I8Packed(x2, 0x32233406u), dot4I8Packed(x2, 0xabee1709u), dot4I8Packed(x2, 0xa91ba8afu), dot4I8Packed(x2, 0x7f0307ebu));
  let h0_0 = lcRpnnActQuant(vec4f(a0_0) * vec4f(4.35274269e-05, 5.66366325e-05, 5.39592620e-05, 1.21824312e-04));
  let a0_1 = vec4i(85, 2423, -2798, 1984) + vec4i(dot4I8Packed(x0, 0x21edcc3bu), dot4I8Packed(x0, 0xce811de8u), dot4I8Packed(x0, 0xbbab54a4u), dot4I8Packed(x0, 0xf0e6edfcu)) + vec4i(dot4I8Packed(x1, 0x160381c4u), dot4I8Packed(x1, 0x1e0cf7c1u), dot4I8Packed(x1, 0xdd114fc8u), dot4I8Packed(x1, 0x7ffff8fdu)) + vec4i(dot4I8Packed(x2, 0xeefc0a1au), dot4I8Packed(x2, 0xf0e99ba1u), dot4I8Packed(x2, 0xb281bf08u), dot4I8Packed(x2, 0xfd0d0d0eu));
  let h0_1 = lcRpnnActQuant(vec4f(a0_1) * vec4f(5.47788331e-05, 5.62023451e-05, 3.78588302e-05, 1.07135173e-04));
  let a0_2 = vec4i(20562, 228, -3610, 19395) + vec4i(dot4I8Packed(x0, 0x12ee9e8cu), dot4I8Packed(x0, 0x1e81f712u), dot4I8Packed(x0, 0xf11303eeu), dot4I8Packed(x0, 0xfb78606cu)) + vec4i(dot4I8Packed(x1, 0xc3fdf4ecu), dot4I8Packed(x1, 0x09fb0d08u), dot4I8Packed(x1, 0xf77ff609u), dot4I8Packed(x1, 0x20014181u)) + vec4i(dot4I8Packed(x2, 0x81ac2f4bu), dot4I8Packed(x2, 0xd5fb1f15u), dot4I8Packed(x2, 0x1c20fe11u), dot4I8Packed(x2, 0xb30de8f3u));
  let h0_2 = lcRpnnActQuant(vec4f(a0_2) * vec4f(5.31879195e-05, 8.74400794e-05, 9.39745078e-05, 3.58562866e-05));
  let a0_3 = vec4i(12191, 18330, -6503, -2847) + vec4i(dot4I8Packed(x0, 0x6d247fbdu), dot4I8Packed(x0, 0x297f9ea1u), dot4I8Packed(x0, 0xff9113a2u), dot4I8Packed(x0, 0xbaaa1781u)) + vec4i(dot4I8Packed(x1, 0x1906e5e5u), dot4I8Packed(x1, 0x22001d07u), dot4I8Packed(x1, 0x41002ecfu), dot4I8Packed(x1, 0x2d17f23bu)) + vec4i(dot4I8Packed(x2, 0x16f3eb8bu), dot4I8Packed(x2, 0xbf043d07u), dot4I8Packed(x2, 0x7fd70129u), dot4I8Packed(x2, 0xe73619a8u));
  let h0_3 = lcRpnnActQuant(vec4f(a0_3) * vec4f(4.27703635e-05, 3.20443469e-05, 5.42627822e-05, 5.32850718e-05));

  let a1_0 = vec4i(41905, -52274, 29806, -2726) + vec4i(dot4I8Packed(h0_0, 0x8b1f61fdu), dot4I8Packed(h0_0, 0xb829d3aeu), dot4I8Packed(h0_0, 0x7f16cdfau), dot4I8Packed(h0_0, 0xc20d94bdu)) + vec4i(dot4I8Packed(h0_1, 0x2de06965u), dot4I8Packed(h0_1, 0x0881a4cbu), dot4I8Packed(h0_1, 0x4f48f2c5u), dot4I8Packed(h0_1, 0x1debe03fu)) + vec4i(dot4I8Packed(h0_2, 0x1911217fu), dot4I8Packed(h0_2, 0x810dd6ffu), dot4I8Packed(h0_2, 0xd70a1d45u), dot4I8Packed(h0_2, 0x4010a723u)) + vec4i(dot4I8Packed(h0_3, 0xae815712u), dot4I8Packed(h0_3, 0x3e0c27d7u), dot4I8Packed(h0_3, 0x9714e160u), dot4I8Packed(h0_3, 0xd9e27ffeu));
  let h1_0 = lcRpnnActQuant(vec4f(a1_0) * vec4f(6.88098444e-05, 9.58690798e-05, 6.49841168e-05, 5.04857162e-05));
  let a1_1 = vec4i(-8814, 39211, 32003, 52195) + vec4i(dot4I8Packed(h0_0, 0x217c121cu), dot4I8Packed(h0_0, 0xc5076079u), dot4I8Packed(h0_0, 0x25d0fee2u), dot4I8Packed(h0_0, 0x0358e1e7u)) + vec4i(dot4I8Packed(h0_1, 0x81f8c927u), dot4I8Packed(h0_1, 0xf7e41c23u), dot4I8Packed(h0_1, 0x7f0c122au), dot4I8Packed(h0_1, 0x0bf44f4bu)) + vec4i(dot4I8Packed(h0_2, 0xbeeec1f4u), dot4I8Packed(h0_2, 0x7f22d8d8u), dot4I8Packed(h0_2, 0xf1f32817u), dot4I8Packed(h0_2, 0x53852e7fu)) + vec4i(dot4I8Packed(h0_3, 0x3a02fed7u), dot4I8Packed(h0_3, 0x5b15fbd6u), dot4I8Packed(h0_3, 0xdb380e49u), dot4I8Packed(h0_3, 0x7fb62501u));
  let h1_1 = lcRpnnActQuant(vec4f(a1_1) * vec4f(9.99271506e-05, 9.12341638e-05, 9.54317511e-05, 6.39197897e-05));
  let a1_2 = vec4i(5372, 25430, -13581, 24734) + vec4i(dot4I8Packed(h0_0, 0x4916b2c0u), dot4I8Packed(h0_0, 0xf68a326fu), dot4I8Packed(h0_0, 0xdef259dbu), dot4I8Packed(h0_0, 0x4d7fb460u)) + vec4i(dot4I8Packed(h0_1, 0x2b53cd81u), dot4I8Packed(h0_1, 0x07193ddbu), dot4I8Packed(h0_1, 0x2f4c450bu), dot4I8Packed(h0_1, 0x9bf60bf9u)) + vec4i(dot4I8Packed(h0_2, 0xe508d148u), dot4I8Packed(h0_2, 0xcef77f19u), dot4I8Packed(h0_2, 0x09c642a9u), dot4I8Packed(h0_2, 0x22061927u)) + vec4i(dot4I8Packed(h0_3, 0xba331255u), dot4I8Packed(h0_3, 0x2c05c92au), dot4I8Packed(h0_3, 0xcf81d2d1u), dot4I8Packed(h0_3, 0xfc051cd4u));
  let h1_2 = lcRpnnActQuant(vec4f(a1_2) * vec4f(8.49608841e-05, 7.72414714e-05, 6.13679658e-05, 8.67644703e-05));
  let a1_3 = vec4i(38792, -16989, 5268, 8241) + vec4i(dot4I8Packed(h0_0, 0x405dbb24u), dot4I8Packed(h0_0, 0xbce19eedu), dot4I8Packed(h0_0, 0x81fe47e6u), dot4I8Packed(h0_0, 0x96d43802u)) + vec4i(dot4I8Packed(h0_1, 0x4749380au), dot4I8Packed(h0_1, 0x071220f0u), dot4I8Packed(h0_1, 0xfbf219d8u), dot4I8Packed(h0_1, 0xfd1df4e4u)) + vec4i(dot4I8Packed(h0_2, 0xd9274f47u), dot4I8Packed(h0_2, 0xe97f2002u), dot4I8Packed(h0_2, 0x31ed0133u), dot4I8Packed(h0_2, 0x7f01c018u)) + vec4i(dot4I8Packed(h0_3, 0x39d881b3u), dot4I8Packed(h0_3, 0xd9f3c001u), dot4I8Packed(h0_3, 0x19d31a1cu), dot4I8Packed(h0_3, 0xf7db282eu));
  let h1_3 = lcRpnnActQuant(vec4f(a1_3) * vec4f(6.34519020e-05, 1.25605817e-04, 1.84783217e-04, 1.01879486e-04));

  let outAcc = vec3i(-36865, -25520, -17238) + vec3i(dot4I8Packed(h1_0, 0xd11d40beu), dot4I8Packed(h1_0, 0x5ace01dcu), dot4I8Packed(h1_0, 0x811efdf8u)) + vec3i(dot4I8Packed(h1_1, 0xd506a7acu), dot4I8Packed(h1_1, 0xf920efecu), dot4I8Packed(h1_1, 0xfe1cf7fbu)) + vec3i(dot4I8Packed(h1_2, 0x2e1cd241u), dot4I8Packed(h1_2, 0x74e79500u), dot4I8Packed(h1_2, 0xdd3620ebu)) + vec3i(dot4I8Packed(h1_3, 0xe84a7fe4u), dot4I8Packed(h1_3, 0x81feffdeu), dot4I8Packed(h1_3, 0xcffd031cu));
  let zOut = vec3f(outAcc) * vec3f(1.15756920e-04, 8.34958046e-05, 1.28288477e-04);
  let tSun = max(0.0, exp(clamp(zOut.x, LC_RPNN_LOG_MIN_SUN, LC_RPNN_LOG_MAX_SUN)) - LC_RPNN_EPS_SUN);
  let eSky = 1.25 / (1.0 + exp(-clamp(zOut.y, -12.0, 12.0)));
  let eGnd = 1.10 / (1.0 + exp(-clamp(zOut.z, -12.0, 12.0)));
  return vec3f(tSun, eSky, eGnd);
}
