// Shared xyzw unit quaternion multiplication, vector rotation, and first-order angular velocity integration.
fn mzQuatMul(a: vec4f, b: vec4f) -> vec4f {
  return vec4f(
    a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z
  );
}

fn mzRotateByQuat(q: vec4f, v: vec3f) -> vec3f {
  let t = 2.0 * cross(q.xyz, v);
  return v + q.w * t + cross(q.xyz, t);
}

fn mzIntegrateQuat(qIn: vec4f, angVel: vec3f, dt: f32) -> vec4f {
  let wLen = length(angVel);
  if (wLen < 1e-5) {
    return qIn;
  }
  let dq = mzQuatMul(vec4f(angVel * (0.5 * dt), 0.0), qIn);
  var q = qIn + dq;
  let qLen = length(q);
  if (qLen < 1e-6) {
    return vec4f(0.0, 0.0, 0.0, 1.0);
  }
  q = q / qLen;
  if (q.w < 0.0) {
    q = -q;
  }
  return q;
}
