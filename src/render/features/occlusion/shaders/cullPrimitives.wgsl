// Two-Pass Reverse-Z HZB + C3 Glass culling for rigid static glTF primitives (WebGPU 1.0 Core, 2 storage bindings).
// `primitives` holds current-pass projected rects; `args` holds [0..n-1] Main args and [n..2n-1] Post args.
// Convention: closest < 0.0 -> frustum-culled; closest >= 1.0 -> near-plane/camera-enclosing (always Main);
// flags bit0 -> History HZB valid for Pass 1, bit1 -> forceMain; firstIndex preserved across indirect writes.
struct Primitive { rect: vec4f, closest: f32, indexCount: u32, flags: u32, firstIndex: u32 }
struct IndexedArgs { count: u32, instances: u32, first: u32, base: i32, instance: u32 }
@group(0) @binding(1) var<storage, read> primitives: array<Primitive>;
@group(0) @binding(2) var<storage, read_write> args: array<IndexedArgs>;

@compute @workgroup_size(64)
fn maskPrimitivesMain(@builtin(global_invocation_id) id: vec3u) {
  let n = arrayLength(&primitives);
  if (id.x >= n) {
    return;
  }
  let p = primitives[id.x];
  if (p.indexCount == 0u || p.closest < 0.0) {
    args[id.x] = IndexedArgs(p.indexCount, 0u, p.firstIndex, 0, 0u);
    args[n + id.x] = IndexedArgs(p.indexCount, 0u, p.firstIndex, 0, 0u);
    return;
  }
  let historyValid = (p.flags & 1u) != 0u;
  let forceMain = (p.flags & 2u) != 0u;
  let occluded = historyValid && !forceMain && fullyOccluded(p.rect, p.closest);
  args[id.x] = IndexedArgs(p.indexCount, select(1u, 0u, occluded), p.firstIndex, 0, 0u);
  args[n + id.x] = IndexedArgs(p.indexCount, select(0u, 1u, occluded), p.firstIndex, 0, 0u);
}

@compute @workgroup_size(64)
fn maskPrimitivesPost(@builtin(global_invocation_id) id: vec3u) {
  let n = arrayLength(&primitives);
  if (id.x >= n) {
    return;
  }
  let postIdx = n + id.x;
  let prev = args[postIdx];
  if (prev.instances == 0u) {
    return;
  }
  let p = primitives[id.x];
  let keep = p.indexCount > 0u && p.closest >= 0.0 && !fullyOccluded(p.rect, p.closest);
  args[postIdx] = IndexedArgs(p.indexCount, select(0u, 1u, keep), p.firstIndex, 0, 0u);
}

@compute @workgroup_size(64)
fn maskPrimitivesGlass(@builtin(global_invocation_id) id: vec3u) {
  let n = arrayLength(&primitives);
  if (id.x >= n) {
    return;
  }
  let p = primitives[id.x];
  if (p.indexCount == 0u) {
    return;
  }
  let keep = p.closest >= 0.0 && !fullyOccluded(p.rect, p.closest);
  args[id.x] = IndexedArgs(p.indexCount, select(0u, 1u, keep), p.firstIndex, 0, 0u);
}
