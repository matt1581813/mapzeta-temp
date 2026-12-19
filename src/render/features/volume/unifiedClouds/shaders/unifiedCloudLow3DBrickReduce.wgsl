@group(1) @binding(0) var<uniform> lc: Low3DParams;
@group(1) @binding(1) var ucLow3dFieldTex: texture_3d<f32>;
@group(1) @binding(2) var<storage, read_write> ucLow3dBricks: array<vec2u>;

@compute @workgroup_size(4, 4, 4)
fn ucLow3dBrickReduceMain(@builtin(global_invocation_id) id: vec3u) {
  // The four stacked ranges begin at brick Z = 0, 12, 20, 26.
  let lvl = u32(id.z >= 12u) + u32(id.z >= 20u) + u32(id.z >= 26u);
  let zr = lcLevelCell(lvl).zw;
  // Expanded -150 m conservative brick halo safely encloses +/-95 m sculpt + 22 m skin + 0.5*dz_L0 (Carbon P0-4).
  let threshold = lcEncodeSignedD(-150.0, lcBand(lvl));
  var bits = vec2u(0u);
  for (var bit = 0u; bit < 64u; bit++) {
    let sub = vec3u(bit, bit >> 2u, bit >> 4u) & vec3u(3u);
    let lo = vec3i(id * 8u + sub * 2u) - vec3i(1);
    // A two-voxel sub-brick plus one halo texel on each face is 4 cubed.
    for (var k = 0; k < 64; k++) {
      let p = lo + vec3i(k & 3, (k >> 2u) & 3, k >> 4u);
      let ijk = vec3i(p.xy & vec2i(255), clamp(p.z, zr.x, zr.x + zr.y - 1));
      let v = textureLoad(ucLow3dFieldTex, ijk, 0);
      if (v.r > threshold && lcDecodeSigma(v.g) > 1e-4) {
        bits[bit >> 5u] |= 1u << (bit & 31u);
        break;
      }
    }
  }
  ucLow3dBricks[id.x + 32u * id.y + 1024u * id.z] = bits;
}
