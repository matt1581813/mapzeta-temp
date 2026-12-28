// Offline 128-bounce Unbiased Ratio-Tracking Adjoint Monte Carlo RPNN v2
// for MapZeta volumetric clouds (16 -> 16 -> 16 -> 3, INT8 WebGPU Core dot4I8Packed).
// Fully unrolled immediate operands: zero local stack arrays, zero texture fetches, 140 dot4 ops,
// and energy-conserving structured sky+ground escape head (0 <= E_ms_sky + E_ms_gnd <= 1.0).

const LC_RPNN_EPS_SUN: f32 = 4.00000000e-04;
const LC_RPNN_LOG_MIN_SUN: f32 = -7.82404601;
const LC_RPNN_LOG_MAX_SUN: f32 = 0.00039992;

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

// Evaluates 128-bounce MC multiple-scattering transport (T_ms_sun [sr^-1], E_ms_sky, E_ms_gnd).
fn lcEvalCloudRpnn(
  f0: vec4f,
  f1: vec4f,
  f2: vec4f,
  f3: vec4f
) -> vec3f {
  let x0 = lcRpnnPackI8x4(f0);
  let x1 = lcRpnnPackI8x4(f1);
  let x2 = lcRpnnPackI8x4(f2);
  let x3 = lcRpnnPackI8x4(f3);

  let a0_0 = vec4i(-163, 4746, 7410, -7160) + vec4i(dot4I8Packed(x0, 0x22fbc51du), dot4I8Packed(x0, 0x0d00107fu), dot4I8Packed(x0, 0x12161dfau), dot4I8Packed(x0, 0x050032c9u)) + vec4i(dot4I8Packed(x1, 0x090581f1u), dot4I8Packed(x1, 0x00090be0u), dot4I8Packed(x1, 0xfcedea1fu), dot4I8Packed(x1, 0xf77fe7feu)) + vec4i(dot4I8Packed(x2, 0xb51d0cf8u), dot4I8Packed(x2, 0xf903ed68u), dot4I8Packed(x2, 0xd5fc3681u), dot4I8Packed(x2, 0x040ffd13u)) + vec4i(dot4I8Packed(x3, 0xd8f8dadfu), dot4I8Packed(x3, 0xf61c0d06u), dot4I8Packed(x3, 0x10afecfau), dot4I8Packed(x3, 0xfdfcf203u));
  let h0_0 = lcRpnnActQuant(vec4f(a0_0) * vec4f(7.29592866e-05, 1.15387826e-04, 1.06566375e-04, 7.67145830e-05));
  let a0_1 = vec4i(4967, 11561, -3340, 7661) + vec4i(dot4I8Packed(x0, 0xf0bbee7fu), dot4I8Packed(x0, 0xfe7fb72au), dot4I8Packed(x0, 0xe7b005d8u), dot4I8Packed(x0, 0x0dc57f02u)) + vec4i(dot4I8Packed(x1, 0xf8fc19c5u), dot4I8Packed(x1, 0xf8f611ceu), dot4I8Packed(x1, 0xfb0e18f5u), dot4I8Packed(x1, 0xf6fe08f9u)) + vec4i(dot4I8Packed(x2, 0xb2af2cd6u), dot4I8Packed(x2, 0xc1cd17d5u), dot4I8Packed(x2, 0xe80e0081u), dot4I8Packed(x2, 0x9be4111du)) + vec4i(dot4I8Packed(x3, 0xf91c67d4u), dot4I8Packed(x3, 0x23d72c23u), dot4I8Packed(x3, 0x1a1dcefeu), dot4I8Packed(x3, 0xf61a32e3u));
  let h0_1 = lcRpnnActQuant(vec4f(a0_1) * vec4f(5.65093469e-05, 5.89328374e-05, 8.66042974e-05, 6.71596063e-05));
  let a0_2 = vec4i(3813, -6841, 7537, -4261) + vec4i(dot4I8Packed(x0, 0xed228115u), dot4I8Packed(x0, 0xfce8e42au), dot4I8Packed(x0, 0x05382081u), dot4I8Packed(x0, 0x05d10b0eu)) + vec4i(dot4I8Packed(x1, 0xee00f101u), dot4I8Packed(x1, 0x027f1304u), dot4I8Packed(x1, 0xf6112807u), dot4I8Packed(x1, 0x01fefbfdu)) + vec4i(dot4I8Packed(x2, 0xbe06eee9u), dot4I8Packed(x2, 0xf900f10fu), dot4I8Packed(x2, 0x52cff859u), dot4I8Packed(x2, 0x7f1000efu)) + vec4i(dot4I8Packed(x3, 0x0604ef29u), dot4I8Packed(x3, 0x0308fdfau), dot4I8Packed(x3, 0xf8093817u), dot4I8Packed(x3, 0x0504ea0eu));
  let h0_2 = lcRpnnActQuant(vec4f(a0_2) * vec4f(9.29288726e-05, 8.48384225e-05, 6.76780764e-05, 9.55855430e-05));
  let a0_3 = vec4i(-2382, -7581, 12896, 3603) + vec4i(dot4I8Packed(x0, 0xee81f9f3u), dot4I8Packed(x0, 0xfeedf10bu), dot4I8Packed(x0, 0xfa317f34u), dot4I8Packed(x0, 0x020aa018u)) + vec4i(dot4I8Packed(x1, 0x7003fffbu), dot4I8Packed(x1, 0xfcfe81fbu), dot4I8Packed(x1, 0xfe0119eau), dot4I8Packed(x1, 0x7f0508f0u)) + vec4i(dot4I8Packed(x2, 0xd5fa04edu), dot4I8Packed(x2, 0xd8eb05f6u), dot4I8Packed(x2, 0xed0e03a4u), dot4I8Packed(x2, 0xf0f5f2e5u)) + vec4i(dot4I8Packed(x3, 0x0808facau), dot4I8Packed(x3, 0x00ff0d02u), dot4I8Packed(x3, 0x25caa9ebu), dot4I8Packed(x3, 0x070ef912u));
  let h0_3 = lcRpnnActQuant(vec4f(a0_3) * vec4f(7.69312901e-05, 1.73600347e-04, 7.73814681e-05, 1.12438400e-04));

  let a1_0 = vec4i(23139, 26016, 5070, 49986) + vec4i(dot4I8Packed(h0_0, 0x372681d3u), dot4I8Packed(h0_0, 0xf5812538u), dot4I8Packed(h0_0, 0xf916f23au), dot4I8Packed(h0_0, 0xfa197f59u)) + vec4i(dot4I8Packed(h0_1, 0x12de2bfdu), dot4I8Packed(h0_1, 0x3cf15708u), dot4I8Packed(h0_1, 0xb2e90f23u), dot4I8Packed(h0_1, 0xff182f1du)) + vec4i(dot4I8Packed(h0_2, 0x282d34c9u), dot4I8Packed(h0_2, 0x30b20bc7u), dot4I8Packed(h0_2, 0x7f340514u), dot4I8Packed(h0_2, 0xa354eb29u)) + vec4i(dot4I8Packed(h0_3, 0x237c17ffu), dot4I8Packed(h0_3, 0x0c375840u), dot4I8Packed(h0_3, 0x04e5e1d4u), dot4I8Packed(h0_3, 0x1224fddeu));
  let h1_0 = lcRpnnActQuant(vec4f(a1_0) * vec4f(1.36692222e-04, 8.57847044e-05, 1.19674856e-04, 7.47393497e-05));
  let a1_1 = vec4i(-15557, 12897, -18744, 27491) + vec4i(dot4I8Packed(h0_0, 0xfcf701ccu), dot4I8Packed(h0_0, 0x11fbe30bu), dot4I8Packed(h0_0, 0xb4c1e61fu), dot4I8Packed(h0_0, 0x0ae5ee1du)) + vec4i(dot4I8Packed(h0_1, 0xc1d4f339u), dot4I8Packed(h0_1, 0x283ad2e6u), dot4I8Packed(h0_1, 0x1faa4327u), dot4I8Packed(h0_1, 0x9e367f12u)) + vec4i(dot4I8Packed(h0_2, 0x59130bf1u), dot4I8Packed(h0_2, 0x2307ed53u), dot4I8Packed(h0_2, 0xe2c825fau), dot4I8Packed(h0_2, 0x2625037au)) + vec4i(dot4I8Packed(h0_3, 0xfb0a8107u), dot4I8Packed(h0_3, 0xc7057fbdu), dot4I8Packed(h0_3, 0xfe3781dbu), dot4I8Packed(h0_3, 0x8cda3a0fu));
  let h1_1 = lcRpnnActQuant(vec4f(a1_1) * vec4f(2.45691685e-04, 1.79568451e-04, 1.08281660e-04, 8.71102820e-05));
  let a1_2 = vec4i(27921, 61054, 30285, -36284) + vec4i(dot4I8Packed(h0_0, 0xfb1d31f3u), dot4I8Packed(h0_0, 0xf8050a01u), dot4I8Packed(h0_0, 0xe62912f8u), dot4I8Packed(h0_0, 0x439a2f97u)) + vec4i(dot4I8Packed(h0_1, 0x0231d3d4u), dot4I8Packed(h0_1, 0x1d4e1b3fu), dot4I8Packed(h0_1, 0x7fc4d6d6u), dot4I8Packed(h0_1, 0x9b3255e8u)) + vec4i(dot4I8Packed(h0_2, 0x7f30de53u), dot4I8Packed(h0_2, 0x56361b2eu), dot4I8Packed(h0_2, 0x0c2aeff4u), dot4I8Packed(h0_2, 0x57cfe210u)) + vec4i(dot4I8Packed(h0_3, 0x43d6e801u), dot4I8Packed(h0_3, 0xa605227fu), dot4I8Packed(h0_3, 0x4534074bu), dot4I8Packed(h0_3, 0xff81aeeau));
  let h1_2 = lcRpnnActQuant(vec4f(a1_2) * vec4f(7.26215294e-05, 6.42797750e-05, 1.07290616e-04, 1.25379971e-04));
  let a1_3 = vec4i(39300, 4511, 19967, 19308) + vec4i(dot4I8Packed(h0_0, 0xc138ea42u), dot4I8Packed(h0_0, 0x73eea3e3u), dot4I8Packed(h0_0, 0xf7e82f21u), dot4I8Packed(h0_0, 0xf403f62du)) + vec4i(dot4I8Packed(h0_1, 0x3bc53eceu), dot4I8Packed(h0_1, 0xdcee2201u), dot4I8Packed(h0_1, 0x103117c8u), dot4I8Packed(h0_1, 0x581814c1u)) + vec4i(dot4I8Packed(h0_2, 0xc73f2c2du), dot4I8Packed(h0_2, 0x14e07f12u), dot4I8Packed(h0_2, 0x130cecf6u), dot4I8Packed(h0_2, 0xecf809f6u)) + vec4i(dot4I8Packed(h0_3, 0x26447ff1u), dot4I8Packed(h0_3, 0xfcd81504u), dot4I8Packed(h0_3, 0xeedf7f17u), dot4I8Packed(h0_3, 0x02f37f01u));
  let h1_3 = lcRpnnActQuant(vec4f(a1_3) * vec4f(8.76806225e-05, 1.43597747e-04, 1.61865610e-04, 2.75590544e-04));

  let outAcc = vec3i(-41153, 32682, 8898) + vec3i(dot4I8Packed(h1_0, 0x12fae20au), dot4I8Packed(h1_0, 0xbb7f1ef9u), dot4I8Packed(h1_0, 0x02d600feu)) + vec3i(dot4I8Packed(h1_1, 0x05d0ed12u), dot4I8Packed(h1_1, 0x27f81415u), dot4I8Packed(h1_1, 0x50fbff22u)) + vec3i(dot4I8Packed(h1_2, 0xd6f1f605u), dot4I8Packed(h1_2, 0x110e243fu), dot4I8Packed(h1_2, 0xe7aead4cu)) + vec3i(dot4I8Packed(h1_3, 0x81d024fau), dot4I8Packed(h1_3, 0x18fe01e1u), dot4I8Packed(h1_3, 0xef0c017fu));
  let zOut = vec3f(outAcc) * vec3f(3.48695437e-04, 1.59935356e-04, 1.36590883e-04);
  let tSun = max(0.0, exp(clamp(zOut.x, LC_RPNN_LOG_MIN_SUN, LC_RPNN_LOG_MAX_SUN)) - LC_RPNN_EPS_SUN);
  let escape = 1.0 / (1.0 + exp(-clamp(zOut.y, -12.0, 12.0)));
  let skyShare = 1.0 / (1.0 + exp(-clamp(zOut.z, -12.0, 12.0)));
  let eSky = escape * skyShare;
  let eGnd = escape * (1.0 - skyShare);
  return vec3f(tSun, eSky, eGnd);
}
