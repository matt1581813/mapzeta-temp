fn atm_sphere(origin: vec3f, direction: vec3f, height: f32, sphere: f32) -> vec2f {
  let b = dot(origin, direction);
  let difference = (atmosphere.radii.x - sphere) + height;
  let c = difference * (atmosphere.radii.x + sphere + height);
  let discriminant = b*b-c;
  if (discriminant < 0.0) { return vec2f(-1.0); }
  let root = sqrt(max(0.0, discriminant));
  return vec2f(-b-root, -b+root);
}
fn atm_segment(ray: AtmosphereRay) -> AtmosphereSegment {
  let shell = atm_sphere(ray.origin, ray.direction, ray.height, atmosphere.radii.y);
  if (shell.y <= 0.0 || ray.height < -0.001) { return AtmosphereSegment(0.0, 0.0, false); }
  let entry = max(shell.x, 0.0);
  var end = shell.y;
  var ground = false;
  let earth = atm_sphere(ray.origin, ray.direction, ray.height, atmosphere.radii.x);
  if (dot(ray.origin, ray.direction) < 0.0 && earth.x >= entry-0.0001 && earth.y >= 0.0) {
    end = max(entry, earth.x); ground = true;
  }
  return AtmosphereSegment(entry, max(entry,end), ground);
}
