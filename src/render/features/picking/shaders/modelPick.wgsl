struct PickVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) id: vec4u,
}

@vertex fn pickModel(@location(0) position:vec3f, @builtin(instance_index) token:u32,
                     @builtin(vertex_index) vertex:u32) -> PickVertex {
  return PickVertex(modelClip(position), vec4u(token, 0u, 0u, vertex));
}

@group(2) @binding(0) var<storage,read> pickPositions:array<f32>;
@group(2) @binding(1) var<storage,read> pickIndices:array<u32>;

@vertex fn pickRange(@builtin(instance_index) token:u32, @builtin(vertex_index) index:u32) -> PickVertex {
  let vertex = pickIndices[index];
  let offset = vertex * 3u;
  let position = vec3f(pickPositions[offset], pickPositions[offset+1u], pickPositions[offset+2u]);
  // Flat interpolation preserves the first corner's physical index and its original vertex.
  return PickVertex(modelClip(position), vec4u(token, 0u, index, vertex));
}

@fragment fn pickFragment(input:PickVertex) -> @location(0) vec4u { return input.id; }
