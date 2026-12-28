// Two-Pass Reverse-Z HZB + C3 Glass culling for GPU-transformed glTF draws using inline GPU-reduced local AABBs.
// Prepended with featureTransformMath.wgsl (mzOrderedU32ToFloat) and fullyOccluded.wgsl (binding 0 pyramid).
// Uses 3 storage buffers (<= 8 WebGPU 1.0 Core limit).

struct DynamicPrimitive {
  origin: vec4f,
  col0: vec4f,
  col1: vec4f,
  col2: vec4f,
  // x: indexCount (0 = skip slot), y: firstIndex, z: flags (bit0: historyValid, bit1: forceMain), w: boundsWordOffset
  info: vec4u,
  // x: invDepthWidth, y: invDepthHeight, z: 0, w: 0
  viewport: vec4f,
}

struct DynamicIndexedArgs {
  count: u32,
  instances: u32,
  first: u32,
  base: i32,
  instance: u32,
}

struct ProjectedDynBox {
  rect: vec4f,
  closest: f32,
  culled: bool,
  crossesNear: bool,
}

@group(0) @binding(1) var<storage, read> dynPrimitives: array<DynamicPrimitive>;
@group(0) @binding(2) var<storage, read_write> dynArgs: array<DynamicIndexedArgs>;
@group(0) @binding(3) var<storage, read> dynDrawBounds: array<u32>;

fn projectDynamicAabb(p: DynamicPrimitive, lo: vec3f, hi: vec3f) -> ProjectedDynBox {
  var left = 1e30;
  var top = 1e30;
  var right = -1e30;
  var bottom = -1e30;
  var closest = 0.0;
  var outCodes = 63u;
  var crossesNear = false;

  for (var i = 0u; i < 8u; i++) {
    let x = select(lo.x, hi.x, (i & 1u) != 0u);
    let y = select(lo.y, hi.y, (i & 2u) != 0u);
    let z = select(lo.z, hi.z, (i & 4u) != 0u);
    let clip = p.origin + p.col0 * x + p.col1 * y + p.col2 * z;
    let w = clip.w;
    var code = 0u;
    if (clip.x < -w) {
      code |= 1u;
    }
    if (clip.x > w) {
      code |= 2u;
    }
    if (clip.y < -w) {
      code |= 4u;
    }
    if (clip.y > w) {
      code |= 8u;
    }
    if (clip.z < 0.0) {
      code |= 16u;
    }
    if (clip.z > w) {
      code |= 32u;
    }
    outCodes &= code;
    if (w <= 0.0 || clip.z >= w) {
      crossesNear = true;
      continue;
    }
    let invW = 1.0 / w;
    let u = 0.5 + 0.5 * clip.x * invW;
    let v = 0.5 - 0.5 * clip.y * invW;
    left = min(left, u);
    right = max(right, u);
    top = min(top, v);
    bottom = max(bottom, v);
    closest = max(closest, clip.z * invW);
  }

  if (outCodes != 0u) {
    return ProjectedDynBox(vec4f(0.0), -1.0, true, false);
  }
  if (crossesNear || left > right || top > bottom) {
    return ProjectedDynBox(vec4f(0.0, 0.0, 1.0, 1.0), 1.0, false, true);
  }
  let gx = p.viewport.x;
  let gy = p.viewport.y;
  let rect = vec4f(
    clamp(left - gx, 0.0, 1.0),
    clamp(top - gy, 0.0, 1.0),
    clamp(right + gx, 0.0, 1.0),
    clamp(bottom + gy, 0.0, 1.0)
  );
  let safeClosest = closest + max(1e-7, closest * 1e-5);
  return ProjectedDynBox(rect, safeClosest, false, false);
}

@compute @workgroup_size(64)
fn maskDynamicPrimitivesMain(@builtin(global_invocation_id) id: vec3u) {
  let n = arrayLength(&dynPrimitives);
  if (id.x >= n) {
    return;
  }
  let p = dynPrimitives[id.x];
  let indexCount = p.info.x;
  let firstIndex = p.info.y;
  if (indexCount == 0u) {
    dynArgs[id.x] = DynamicIndexedArgs(0u, 0u, firstIndex, 0, 0u);
    dynArgs[n + id.x] = DynamicIndexedArgs(0u, 0u, firstIndex, 0, 0u);
    return;
  }
  let b = p.info.w;
  if (dynDrawBounds[b + 6u] == 0u) {
    dynArgs[id.x] = DynamicIndexedArgs(indexCount, 1u, firstIndex, 0, 0u);
    dynArgs[n + id.x] = DynamicIndexedArgs(indexCount, 0u, firstIndex, 0, 0u);
    return;
  }
  let lo = vec3f(
    mzOrderedU32ToFloat(dynDrawBounds[b]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 1u]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 2u])
  );
  let hi = vec3f(
    mzOrderedU32ToFloat(dynDrawBounds[b + 3u]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 4u]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 5u])
  );
  let proj = projectDynamicAabb(p, lo, hi);
  if (proj.culled) {
    dynArgs[id.x] = DynamicIndexedArgs(indexCount, 0u, firstIndex, 0, 0u);
    dynArgs[n + id.x] = DynamicIndexedArgs(indexCount, 0u, firstIndex, 0, 0u);
    return;
  }
  let historyValid = (p.info.z & 1u) != 0u;
  let forceMain = (p.info.z & 2u) != 0u;
  let occluded = historyValid && !forceMain && !proj.crossesNear && fullyOccluded(proj.rect, proj.closest);
  dynArgs[id.x] = DynamicIndexedArgs(indexCount, select(1u, 0u, occluded), firstIndex, 0, 0u);
  dynArgs[n + id.x] = DynamicIndexedArgs(indexCount, select(0u, 1u, occluded), firstIndex, 0, 0u);
}

@compute @workgroup_size(64)
fn maskDynamicPrimitivesPost(@builtin(global_invocation_id) id: vec3u) {
  let n = arrayLength(&dynPrimitives);
  if (id.x >= n) {
    return;
  }
  let postIdx = n + id.x;
  let prev = dynArgs[postIdx];
  if (prev.instances == 0u) {
    return;
  }
  let p = dynPrimitives[id.x];
  let indexCount = p.info.x;
  let firstIndex = p.info.y;
  if (indexCount == 0u) {
    dynArgs[postIdx] = DynamicIndexedArgs(0u, 0u, firstIndex, 0, 0u);
    return;
  }
  let b = p.info.w;
  if (dynDrawBounds[b + 6u] == 0u) {
    dynArgs[postIdx] = DynamicIndexedArgs(indexCount, 1u, firstIndex, 0, 0u);
    return;
  }
  let lo = vec3f(
    mzOrderedU32ToFloat(dynDrawBounds[b]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 1u]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 2u])
  );
  let hi = vec3f(
    mzOrderedU32ToFloat(dynDrawBounds[b + 3u]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 4u]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 5u])
  );
  let proj = projectDynamicAabb(p, lo, hi);
  let keep = !proj.culled && (proj.crossesNear || !fullyOccluded(proj.rect, proj.closest));
  dynArgs[postIdx] = DynamicIndexedArgs(indexCount, select(0u, 1u, keep), firstIndex, 0, 0u);
}

@compute @workgroup_size(64)
fn maskDynamicPrimitivesGlass(@builtin(global_invocation_id) id: vec3u) {
  let n = arrayLength(&dynPrimitives);
  if (id.x >= n) {
    return;
  }
  let p = dynPrimitives[id.x];
  let indexCount = p.info.x;
  let firstIndex = p.info.y;
  if (indexCount == 0u) {
    return;
  }
  let b = p.info.w;
  if (dynDrawBounds[b + 6u] == 0u) {
    dynArgs[id.x] = DynamicIndexedArgs(indexCount, 1u, firstIndex, 0, 0u);
    return;
  }
  let lo = vec3f(
    mzOrderedU32ToFloat(dynDrawBounds[b]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 1u]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 2u])
  );
  let hi = vec3f(
    mzOrderedU32ToFloat(dynDrawBounds[b + 3u]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 4u]),
    mzOrderedU32ToFloat(dynDrawBounds[b + 5u])
  );
  let proj = projectDynamicAabb(p, lo, hi);
  let keep = !proj.culled && (proj.crossesNear || !fullyOccluded(proj.rect, proj.closest));
  dynArgs[id.x] = DynamicIndexedArgs(indexCount, select(0u, 1u, keep), firstIndex, 0, 0u);
}
