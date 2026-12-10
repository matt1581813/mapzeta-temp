// Dedicated fullscreen triangle vertex shader (never compiles the cloud fragment library).
@vertex fn ucVertexMain(@builtin(vertex_index) idx: u32) -> @builtin(position) vec4f {
  let verts = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(verts[idx], 0.0, 1.0);
}
