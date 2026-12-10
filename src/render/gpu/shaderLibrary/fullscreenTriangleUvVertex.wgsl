// Dedicated fullscreen triangle vertex shader emitting [0, 1] top-left UVs across the viewport.
// Keeps lightweight post-process vertex stages decoupled from heavy fragment shader modules.
struct MzFullscreenUvOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};

@vertex fn mzFullscreenUvVertexMain(@builtin(vertex_index) idx: u32) -> MzFullscreenUvOut {
  let verts = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  let uvs = array<vec2f, 3>(vec2f(0.0, 1.0), vec2f(2.0, 1.0), vec2f(0.0, -1.0));
  return MzFullscreenUvOut(vec4f(verts[idx], 0.0, 1.0), uvs[idx]);
}
