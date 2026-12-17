// Shared per-piece initialization ABI and quaternion-to-3x4 rigid matrix conversion for fracture compute shaders.
struct FracturePieceInit {
  centroidMass: vec4f,
  extentsRad: vec4f,
  upGround: vec4f,
  materialCfg: vec4f,
  aeroCfg: vec4f,
  ownerInfo: vec4u,
}

fn mzQuatPosToRigidRows(q: vec4f, pos: vec3f) -> array<vec4f, 3> {
  let xx = q.x * q.x;
  let yy = q.y * q.y;
  let zz = q.z * q.z;
  let xy = q.x * q.y;
  let xz = q.x * q.z;
  let yz = q.y * q.z;
  let wx = q.w * q.x;
  let wy = q.w * q.y;
  let wz = q.w * q.z;
  return array<vec4f, 3>(
    vec4f(1.0 - 2.0 * (yy + zz), 2.0 * (xy - wz), 2.0 * (xz + wy), pos.x),
    vec4f(2.0 * (xy + wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz - wx), pos.y),
    vec4f(2.0 * (xz - wy), 2.0 * (yz + wx), 1.0 - 2.0 * (xx + yy), pos.z)
  );
}
