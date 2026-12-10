// Cross-BANK copies consume flattened independent targets; no vertex or normal decoding is repeated.
@group(0) @binding(0) var<storage, read> references: array<vec2u>;
@group(0) @binding(1) var<storage, read> sourcePositions: array<f32>;
@group(0) @binding(2) var<storage, read> sourceNormals: array<f32>;
@group(0) @binding(3) var<storage, read_write> targetPositions: array<f32>;
@group(0) @binding(4) var<storage, read_write> targetNormals: array<f32>;

@compute @workgroup_size(256)
fn copyReferences(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= arrayLength(&references)) {
    return;
  }
  let addresses = references[id.x];
  for (var component = 0u; component < 3u; component++) {
    targetPositions[addresses.y * 3u + component] = sourcePositions[addresses.x * 3u + component];
    targetNormals[addresses.y * 3u + component] = sourceNormals[addresses.x * 3u + component];
  }
}
