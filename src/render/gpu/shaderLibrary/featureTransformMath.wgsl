// Shared ordered-u32 atomic float encoding, rotation matrices, and 3x4 pivot affine math
// used across Nanite/glTF FeatureTransform, bounds reduction, and dynamic node bounds refit.
struct _mz_Affine3x4 {
  r0: vec4f,
  r1: vec4f,
  r2: vec4f,
}

fn mzFloatToOrderedU32(v: f32) -> u32 {
  let u = bitcast<u32>(v);
  return select(u | 0x80000000u, ~u, (u & 0x80000000u) != 0u);
}

fn mzOrderedU32ToFloat(u: u32) -> f32 {
  let raw = select(~u, u & 0x7fffffffu, (u & 0x80000000u) != 0u);
  return bitcast<f32>(raw);
}

fn axisAngleMat3(axisIn: vec3f, angle: f32) -> mat3x3f {
  let len = length(axisIn);
  if (len < 1e-6 || abs(angle) < 1e-6) {
    return mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0));
  }
  let a = axisIn / len;
  let s = sin(angle);
  let c = cos(angle);
  let t = 1.0 - c;
  return mat3x3f(
    vec3f(t * a.x * a.x + c, t * a.x * a.y + s * a.z, t * a.x * a.z - s * a.y),
    vec3f(t * a.x * a.y - s * a.z, t * a.y * a.y + c, t * a.y * a.z + s * a.x),
    vec3f(t * a.x * a.z + s * a.y, t * a.y * a.z - s * a.x, t * a.z * a.z + c)
  );
}

fn eulerXyzMat3(rot: vec3f) -> mat3x3f {
  let cx = cos(rot.x);
  let sx = sin(rot.x);
  let cy = cos(rot.y);
  let sy = sin(rot.y);
  let cz = cos(rot.z);
  let sz = sin(rot.z);
  let rx = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, cx, sx), vec3f(0.0, -sx, cx));
  let ry = mat3x3f(vec3f(cy, 0.0, -sy), vec3f(0.0, 1.0, 0.0), vec3f(sy, 0.0, cy));
  let rz = mat3x3f(vec3f(cz, sz, 0.0), vec3f(-sz, cz, 0.0), vec3f(0.0, 0.0, 1.0));
  return rz * ry * rx;
}

fn _mz_identityAffine() -> _mz_Affine3x4 {
  return _mz_Affine3x4(
    vec4f(1.0, 0.0, 0.0, 0.0),
    vec4f(0.0, 1.0, 0.0, 0.0),
    vec4f(0.0, 0.0, 1.0, 0.0)
  );
}

fn _mz_buildPivotAffine(rotMat: mat3x3f, scaleVec: vec3f, translation: vec3f, pivot: vec3f) -> _mz_Affine3x4 {
  let c0 = rotMat[0] * scaleVec.x;
  let c1 = rotMat[1] * scaleVec.y;
  let c2 = rotMat[2] * scaleVec.z;
  let r0 = vec3f(c0.x, c1.x, c2.x);
  let r1 = vec3f(c0.y, c1.y, c2.y);
  let r2 = vec3f(c0.z, c1.z, c2.z);
  let t = translation + pivot - vec3f(dot(r0, pivot), dot(r1, pivot), dot(r2, pivot));
  return _mz_Affine3x4(vec4f(r0, t.x), vec4f(r1, t.y), vec4f(r2, t.z));
}

fn _mz_mulAffine(a: _mz_Affine3x4, b: _mz_Affine3x4) -> _mz_Affine3x4 {
  let bc0 = vec3f(b.r0.x, b.r1.x, b.r2.x);
  let bc1 = vec3f(b.r0.y, b.r1.y, b.r2.y);
  let bc2 = vec3f(b.r0.z, b.r1.z, b.r2.z);
  let bt = vec3f(b.r0.w, b.r1.w, b.r2.w);
  let a0 = a.r0.xyz;
  let a1 = a.r1.xyz;
  let a2 = a.r2.xyz;
  return _mz_Affine3x4(
    vec4f(dot(a0, bc0), dot(a0, bc1), dot(a0, bc2), dot(a0, bt) + a.r0.w),
    vec4f(dot(a1, bc0), dot(a1, bc1), dot(a1, bc2), dot(a1, bt) + a.r1.w),
    vec4f(dot(a2, bc0), dot(a2, bc1), dot(a2, bc2), dot(a2, bt) + a.r2.w)
  );
}
