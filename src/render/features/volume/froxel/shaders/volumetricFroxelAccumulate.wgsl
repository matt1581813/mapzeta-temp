// Front-to-back exponential-slice analytic accumulation for 3D Froxel volumetric fog & Tyndall rays.
// Dispatches 1 thread per (x, y) screen column and writes cumulative (L_acc.rgb >= 0, T_acc in [0,1])
// integrated up to each slice's back face z_{k+1}.

struct VolumetricFroxelAccumUniforms {
  pad0: vec4f,
  pad1: vec4f,
  pad2: vec4f,
  pad3: vec4f,
  pad4: vec4f,
  pad5: vec4f,
  pad6: vec4f,
  pad7: vec4f,
  pad8: vec4f,
  pad9: vec4f,
  froxelDims: vec4f, // x = W, y = H, z = D, w = 1/D
  depthRange: vec4f, // x = zNear, y = zFar, z = log(zFar/zNear), w = 1/log(zFar/zNear)
};

@group(0) @binding(0) var<uniform> vfa: VolumetricFroxelAccumUniforms;
@group(1) @binding(0) var vfaScatterIn: texture_3d<f32>;
@group(1) @binding(1) var vfaIntegratedOut: texture_storage_3d<rgba16float, write>;

var<workgroup> wgSliceDz: array<f32, 128>;

@compute @workgroup_size(8, 8, 1)
fn volumetricFroxelAccumulateMain(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  let w = u32(vfa.froxelDims.x + 0.5);
  let h = u32(vfa.froxelDims.y + 0.5);
  let d = u32(vfa.froxelDims.z + 0.5);
  let zNear = vfa.depthRange.x;
  let logRatio = vfa.depthRange.z;
  let invD = vfa.froxelDims.w;
  let tid = lid.y * 8u + lid.x;
  let cachedSlices = min(d, 128u);
  for (var s = tid; s < cachedSlices; s += 64u) {
    let z0 = select(zNear, zNear * exp(logRatio * (f32(s) * invD)), s > 0u);
    let z1 = zNear * exp(logRatio * (f32(s + 1u) * invD));
    wgSliceDz[s] = max(0.01, z1 - z0);
  }
  workgroupBarrier();

  if (gid.x >= w || gid.y >= h) {
    return;
  }

  var accLight = vec3f(0.0);
  var accTrans = 1.0;

  for (var k = 0u; k < d; k++) {
    var dz: f32;
    if (k < 128u) {
      dz = wgSliceDz[k];
    } else {
      let z0 = zNear * exp(logRatio * (f32(k) * invD));
      let z1 = zNear * exp(logRatio * (f32(k + 1u) * invD));
      dz = max(0.01, z1 - z0);
    }

    let cell = textureLoad(vfaScatterIn, vec3i(i32(gid.x), i32(gid.y), i32(k)), 0);
    let cFinR = (bitcast<vec3u>(cell.rgb) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
    let cFinA = (bitcast<u32>(cell.a) & 0x7f800000u) != 0x7f800000u;
    let cRgb = select(vec3f(0.0), clamp(cell.rgb, vec3f(0.0), vec3f(50000.0)), cFinR);
    let sigmaT = select(0.0, clamp(cell.a, 0.0, 100.0), cFinA);
    let tau = sigmaT * dz;
    let stepT = exp(-tau);
    let sliceInt = select(dz, (1.0 - stepT) / max(sigmaT, 1e-6), tau > 0.001);

    accLight += accTrans * (cRgb * sliceInt);
    accTrans *= stepT;

    let lFin = (bitcast<vec3u>(accLight) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
    let tFin = (bitcast<u32>(accTrans) & 0x7f800000u) != 0x7f800000u;
    let lSafe = select(vec3f(0.0), clamp(accLight, vec3f(0.0), vec3f(50000.0)), lFin);
    let tSafe = select(1.0, clamp(accTrans, 0.0, 1.0), tFin);
    textureStore(
      vfaIntegratedOut,
      vec3i(i32(gid.x), i32(gid.y), i32(k)),
      vec4f(lSafe, tSafe)
    );
  }
}
