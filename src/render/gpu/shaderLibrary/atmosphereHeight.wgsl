fn atm_height(origin: vec3f, originHeight: f32, delta: vec3f) -> f32 {
  return originHeight + (2.0 * dot(origin, delta) + dot(delta, delta)) / (length(origin) + length(origin + delta));
}
