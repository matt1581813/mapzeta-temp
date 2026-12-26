// Cohesive architectural daylight rig shared across Nanite VisBuffer resolve, cluster raster, and fracture shards.
fn mzSafeNormal(rawNormal: vec3f) -> vec3f {
  let nLen = length(rawNormal);
  return select(vec3f(0.0, 0.0, 1.0), rawNormal / nLen, nLen > 1e-5);
}

// Convert glTF Y-up local vectors into ENU Z-up (matching GLTF_TO_LOCAL: X->North(Y), Y->Up(Z), Z->East(X)).
fn mzArchToZUp(v: vec3f, isYUp: bool) -> vec3f {
  return select(v, vec3f(v.z, v.x, v.y), isYUp);
}

fn mzArchSunDir() -> vec3f {
  return normalize(vec3f(0.56, 0.38, 0.73));
}

fn mzArchFillDir() -> vec3f {
  return normalize(vec3f(-0.62, -0.45, 0.38));
}

fn mzArchViewProxy() -> vec3f {
  return normalize(vec3f(0.42, 0.42, 0.32));
}
