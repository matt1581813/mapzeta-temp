@group(1) @binding(0) var<uniform> lc: Low3DParams;
@group(1) @binding(1) var ucLow3dEnvOut: texture_storage_2d_array<rgba16float, write>;

@compute @workgroup_size(8, 8, 1)
fn ucLow3dEnvBakeMain(@builtin(global_invocation_id) id: vec3u) {
  if (id.y >= lc.bakeCtrl.z) { return; }
  let lvl = lc.bakeCtrl.x;
  let ij = vec2i(id.xy + vec2u(0u, lc.bakeCtrl.y));
  let amPos = lcGridXY(lvl, ij) + lc.airmassShift.xy;
  textureStore(ucLow3dEnvOut, lcRing(lvl, ij), i32(lvl), lcWeather(amPos));
}
