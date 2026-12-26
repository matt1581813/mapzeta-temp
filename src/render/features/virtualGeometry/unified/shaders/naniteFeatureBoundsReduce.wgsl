// GPU-driven per-feature local AABB & centroid reduction from resident Nanite clusters (WebGPU 1.0 Core).
// Prepended with featureTransformMath.wgsl, common/naniteClusterAbi.wgsl, common/naniteClusterDecode.wgsl, and naniteFeatureStyle.wgsl.
struct ReduceParams {
  // x: itemCount, y: localCount, z: bankIndex, w: itemStart
  info: vec4u,
}

@group(0) @binding(0) var<uniform> rp: ReduceParams;
@group(0) @binding(1) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(2) var<storage, read> chunkBank: array<u32>;
@group(0) @binding(3) var<storage, read> featureStyleArena: array<u32>;
// Each entry: x = clusterSlot, y = representative component index, z = reserved, w = reserved
@group(0) @binding(4) var<storage, read> clusterList: array<vec4u>;
// Per-feature 8 words: [minX, minY, minZ, maxX, maxY, maxZ (ordered u32), repCompIndex, validFlag]
@group(0) @binding(5) var<storage, read_write> featureBounds: array<atomic<u32>>;

// mzFloatToOrderedU32, decodeStripTriangle, and readLocalPosition are prepended from shared shader libraries.

fn expandFeatureBounds(localId: u32, pMin: vec3f, pMax: vec3f, compIndex: u32) {
  if (localId >= rp.info.y) {
    return;
  }
  let base = localId * 8u;
  // Once a feature's initial bounds are locked (flag == 2), streaming finer detail pages must not
  // drift its centroid or jitter its exploded position.
  if (atomicLoad(&featureBounds[base + 7u]) == 2u) {
    return;
  }
  atomicMin(&featureBounds[base], mzFloatToOrderedU32(pMin.x));
  atomicMin(&featureBounds[base + 1u], mzFloatToOrderedU32(pMin.y));
  atomicMin(&featureBounds[base + 2u], mzFloatToOrderedU32(pMin.z));
  atomicMax(&featureBounds[base + 3u], mzFloatToOrderedU32(pMax.x));
  atomicMax(&featureBounds[base + 4u], mzFloatToOrderedU32(pMax.y));
  atomicMax(&featureBounds[base + 5u], mzFloatToOrderedU32(pMax.z));
  atomicMin(&featureBounds[base + 6u], compIndex);
  atomicStore(&featureBounds[base + 7u], 1u);
}

@compute @workgroup_size(64)
fn initFeatureBounds(@builtin(global_invocation_id) gid: vec3u) {
  let localId = gid.x;
  if (localId >= rp.info.y) {
    return;
  }
  let base = localId * 8u;
  atomicStore(&featureBounds[base], 0xffffffffu);
  atomicStore(&featureBounds[base + 1u], 0xffffffffu);
  atomicStore(&featureBounds[base + 2u], 0xffffffffu);
  atomicStore(&featureBounds[base + 3u], 0u);
  atomicStore(&featureBounds[base + 4u], 0u);
  atomicStore(&featureBounds[base + 5u], 0u);
  atomicStore(&featureBounds[base + 6u], 0xffffffffu);
  atomicStore(&featureBounds[base + 7u], 0u);
}

@compute @workgroup_size(64)
fn reduceFeatureBounds(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  if (idx >= rp.info.x) {
    return;
  }
  let item = clusterList[rp.info.w + idx];
  let clusterSlot = item.x;
  let compIndex = item.y;
  let rec = clusterDirectory[clusterSlot];
  if ((rec.packedBankCounts & 0xffu) != rp.info.z) {
    return;
  }
  if ((rec.featureMeta & 0x80000000u) == 0u) {
    return;
  }
  let mode = (rec.featureMeta >> 29u) & 3u;
  if (mode == 0u) {
    let constantId = rec.featureMeta & 0x1fffffffu;
    if (constantId != 0x1fffffffu) {
      expandFeatureBounds(constantId, rec.aabbMin, rec.aabbMax, compIndex);
    }
    return;
  }
  let hdr0 = chunkBank[rec.chunkWordOffset];
  let triCount = (hdr0 >> 9u) & 0xffu;
  let stripWordOffset = chunkBank[rec.chunkWordOffset + 7u];
  let stripBase = rec.chunkWordOffset + stripWordOffset;
  // Both mode 1 (per-triangle) and mode 2 (per-vertex via provoking first vertex tri.x) decode exact
  // triangle vertices to match Raster / VisRaster / VisResolve / Pick / Outline attribution bit-for-bit.
  for (var t = 0u; t < triCount; t++) {
    let tri = decodeClusterTriangle(hdr0, stripBase, triCount, t);
    let localId = decodeClusterFeatureId(rec.featureMeta, rec.featureDataByteOffset, t, tri.x);
    if (localId < rp.info.y) {
      let p0 = readLocalPosition(rec.chunkWordOffset, hdr0, tri.x);
      let p1 = readLocalPosition(rec.chunkWordOffset, hdr0, tri.y);
      let p2 = readLocalPosition(rec.chunkWordOffset, hdr0, tri.z);
      let tMin = min(p0, min(p1, p2));
      let tMax = max(p0, max(p1, p2));
      expandFeatureBounds(localId, tMin, tMax, compIndex);
    }
  }
}

@compute @workgroup_size(64)
fn lockFeatureBounds(@builtin(global_invocation_id) gid: vec3u) {
  let localId = gid.x;
  if (localId >= rp.info.y) {
    return;
  }
  let base = localId * 8u;
  if (atomicLoad(&featureBounds[base + 7u]) == 1u) {
    atomicStore(&featureBounds[base + 7u], 2u);
  }
}
