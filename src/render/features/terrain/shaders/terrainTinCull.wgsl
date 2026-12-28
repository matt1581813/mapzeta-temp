// Route B (Online Native Irregular TIN Meshlet Nanite) Two-Pass GPU compute culling & indirect compaction.
// Dynamically expands ENU OBB + bounding sphere for vertical exaggeration, lateral tile curvature, and
// bidirectional modification map bounds; skips backface cone culling when deformed; supports strict allClip rejection.
// Uses 6 storage bindings (strictly within core WebGPU baseline limit of 8).

struct TerrainTinUniforms {
  relativeViewProjection: mat4x4<f32>,
  cameraHigh: vec4<f32>,
  cameraLow: vec4<f32>,
  baseColor: vec4<f32>,
  frustumPlanes: array<vec4<f32>, 6>,
  cameraScaled: vec4<f32>,
  ellipsoidInvRadii: vec4<f32>,
  counts: vec4<u32>,
  prevRelativeViewProjection: mat4x4<f32>,
  prevCameraHigh: vec4<f32>,
  prevCameraLow: vec4<f32>,
}

struct TerrainTinTileAnchor {
  anchorHighMinH: vec4<f32>,
  anchorLowMaxH: vec4<f32>,
  tileInfo: vec4<u32>,
  upRef: vec4<f32>,
  eastRef: vec4<f32>,
  northRef: vec4<f32>,
  rectOriginHL: vec4<f32>,
  rectSpan: vec4<f32>,
}

struct TerrainTinClusterMeta {
  boundSphere: vec4<f32>,
  normalCone: vec4<f32>,
  geomSpan: vec4<u32>,
  metaInfo: vec4<u32>,
  enuMin: vec4<f32>,
  enuMax: vec4<f32>,
}

struct TerrainTinIndirectStats {
  mainSolidVertexCount: u32,
  mainSolidInstanceCount: atomic<u32>,
  mainSolidFirstVertex: u32,
  mainSolidFirstInstance: u32,
  padA0: u32,
  padA1: u32,
  padA2: u32,
  padA3: u32,

  mainWireVertexCount: u32,
  mainWireInstanceCount: atomic<u32>,
  mainWireFirstVertex: u32,
  mainWireFirstInstance: u32,
  padB0: u32,
  padB1: u32,
  padB2: u32,
  padB3: u32,

  postSolidVertexCount: u32,
  postSolidInstanceCount: atomic<u32>,
  postSolidFirstVertex: u32,
  postSolidFirstInstance: u32,
  padC0: u32,
  padC1: u32,
  padC2: u32,
  padC3: u32,

  postWireVertexCount: u32,
  postWireInstanceCount: atomic<u32>,
  postWireFirstVertex: u32,
  postWireFirstInstance: u32,
  padD0: u32,
  padD1: u32,
  padD2: u32,
  padD3: u32,

  postDispatchWgX: atomic<u32>,
  postDispatchWgY: u32,
  postDispatchWgZ: u32,
  occludedCandidateCount: atomic<u32>,

  visibleMain: atomic<u32>,
  visiblePost: atomic<u32>,
  culledFrustum: atomic<u32>,
  culledHorizon: atomic<u32>,
  culledBackface: atomic<u32>,
  culledOcclusion: atomic<u32>,
  totalTriangles: atomic<u32>,
  maxLevelUsed: atomic<u32>,
  queueOverflow: atomic<u32>,
  padS0: u32,
  padS1: u32,
  padS2: u32,
}

const MAX_VISIBLE_TIN_CLUSTERS: u32 = 65536u;
const VERTS_PER_SOLID_CLUSTER: u32 = 384u;
const VERTS_PER_WIRE_CLUSTER: u32 = 768u;

@group(0) @binding(0) var<uniform> tinView: TerrainTinUniforms;
@group(0) @binding(1) var<storage, read> tinTiles: array<TerrainTinTileAnchor>;
@group(0) @binding(2) var<storage, read> tinClusters: array<TerrainTinClusterMeta>;
@group(0) @binding(3) var<storage, read> tinCandidateIds: array<u32>;
@group(0) @binding(4) var<storage, read_write> tinVisibleIds: array<u32>;
@group(0) @binding(5) var<storage, read_write> tinOccludedIds: array<u32>;
@group(0) @binding(6) var<storage, read_write> tinIndirectStats: TerrainTinIndirectStats;
@group(0) @binding(7) var pyramid: texture_2d<f32>;
@group(0) @binding(8) var<uniform> tinMod: TerrainModifierUniforms;
@group(0) @binding(9) var tinModBounds: texture_2d_array<f32>;

struct TinExpandedBounds {
  enuMin: vec3<f32>,
  enuMax: vec3<f32>,
  sphereCenterRel: vec3<f32>,
  sphereRadius: f32,
  deformed: u32,
  allClipped: u32,
}

// Compute conservative ENU OBB + derived bounding sphere under vertical exaggeration,
// lateral tile curvature (sinHalfAngle), skirt scaling, and modification pyramid bounds.
fn tinComputeExpandedBounds(tile: TerrainTinTileAnchor, cluster: TerrainTinClusterMeta) -> TinExpandedBounds {
  let exag = tinMod.exagSea.x;
  let relH = tinMod.exagSea.y;
  var lo = cluster.enuMin.xyz;
  var hi = cluster.enuMax.xyz;
  var deformed = select(0u, 1u, abs(exag - 1.0) > 1.0e-5);
  var allClipped = 0u;

  var rawMinH = tile.anchorHighMinH.w;
  var rawMaxH = tile.anchorLowMaxH.w;
  var modMinH = rawMinH;
  var modMaxH = rawMaxH;

  if (tinMod.counts.x > 0u && tile.rectSpan.x > 0.0 && tile.rectSpan.y > 0.0) {
    let mb = tmQueryBoundsPyramid(
      &tinMod,
      tinModBounds,
      tile.rectOriginHL.x,
      tile.rectOriginHL.y,
      tile.rectOriginHL.z,
      tile.rectOriginHL.w,
      tile.rectSpan.x,
      tile.rectSpan.y,
      0.0,
      0.0,
      1.0,
      1.0,
      rawMinH,
      rawMaxH
    );
    if (mb.w >= 0.99) {
      allClipped = 1u;
    }
    if (mb.z > 0.0) {
      modMinH = mb.x;
      modMaxH = mb.y;
      deformed = 1u;
    }
  }

  if (deformed != 0u) {
    let effMinA = relH + (modMinH - relH) * exag;
    let effMaxB = relH + (modMaxH - relH) * exag;
    let effMin = min(effMinA, effMaxB);
    let effMax = max(effMinA, effMaxB);
    let skirtExtra = tile.upRef.w * max(0.0, exag - 1.0);

    // Conservative vertical displacement range relative to originally baked vertex heights in [rawMinH, rawMaxH].
    let dzMin = min(0.0, effMin - rawMaxH - skirtExtra);
    let dzMax = max(0.0, effMax - rawMinH);
    let lateralPad = max(abs(dzMin), abs(dzMax)) * tile.eastRef.w;

    lo = vec3<f32>(lo.x - lateralPad, lo.y - lateralPad, lo.z + dzMin);
    hi = vec3<f32>(hi.x + lateralPad, hi.y + lateralPad, hi.z + dzMax);

    let enuCenter = 0.5 * (lo + hi);
    let enuHalf = 0.5 * max(vec3<f32>(0.0), hi - lo);
    let centerRel =
      tile.eastRef.xyz * enuCenter.x +
      tile.northRef.xyz * enuCenter.y +
      tile.upRef.xyz * enuCenter.z;
    let radius = length(enuHalf) + 2.0;
    return TinExpandedBounds(lo, hi, centerRel, radius, 1u, allClipped);
  }

  return TinExpandedBounds(lo, hi, cluster.boundSphere.xyz, cluster.boundSphere.w, 0u, allClipped);
}

fn tinIsEnuObbOccluded(
  tile: TerrainTinTileAnchor,
  lo: vec3<f32>,
  hi: vec3<f32>,
  vp: mat4x4<f32>,
  camHigh: vec3<f32>,
  camLow: vec3<f32>
) -> bool {
  if (lo.x > hi.x || lo.y > hi.y || lo.z > hi.z) {
    return false;
  }
  let tileRte = translateHighLowRelativeToEye(
    tile.anchorHighMinH.xyz,
    tile.anchorLowMaxH.xyz,
    camHigh,
    camLow
  );
  let origin = vp * vec4<f32>(tileRte, 1.0);
  let col0 = vp * vec4<f32>(tile.eastRef.xyz, 0.0);
  let col1 = vp * vec4<f32>(tile.northRef.xyz, 0.0);
  let col2 = vp * vec4<f32>(tile.upRef.xyz, 0.0);

  var uvMin = vec2<f32>(1.0e30, 1.0e30);
  var uvMax = vec2<f32>(-1.0e30, -1.0e30);
  var nearest = 0.0;
  var outCodes = 63u;
  for (var corner: u32 = 0u; corner < 8u; corner = corner + 1u) {
    let p = select(lo, hi, (vec3<u32>(corner) & vec3<u32>(1u, 2u, 4u)) != vec3<u32>(0u));
    let clip = col0 * p.x + col1 * p.y + col2 * p.z + origin;
    var code = 0u;
    if (clip.x < -clip.w) { code |= 1u; }
    if (clip.x > clip.w) { code |= 2u; }
    if (clip.y < -clip.w) { code |= 4u; }
    if (clip.y > clip.w) { code |= 8u; }
    if (clip.z < 0.0) { code |= 16u; }
    if (clip.z > clip.w) { code |= 32u; }
    outCodes &= code;
    if (clip.w <= 0.0 || clip.z >= clip.w) {
      return false;
    }
    let invW = 1.0 / clip.w;
    let uv = (clip.xy * invW) * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5, 0.5);
    uvMin = min(uvMin, uv);
    uvMax = max(uvMax, uv);
    nearest = max(nearest, clip.z * invW);
  }
  if (outCodes != 0u) {
    return false;
  }
  let guard = vec2<f32>(0.5, 0.5) / vec2<f32>(textureDimensions(pyramid, 0));
  let rect = vec4<f32>(uvMin - guard, uvMax + guard);
  if (rect.z < 0.0 || rect.x > 1.0 || rect.w < 0.0 || rect.y > 1.0) {
    return false;
  }
  let bias = nearest + max(2.0e-6, nearest * 2.0e-5);
  return footprintOccludedFast(rect, bias);
}

@compute @workgroup_size(1)
fn resetIndirect() {
  tinIndirectStats.mainSolidVertexCount = VERTS_PER_SOLID_CLUSTER;
  atomicStore(&tinIndirectStats.mainSolidInstanceCount, 0u);
  tinIndirectStats.mainSolidFirstVertex = 0u;
  tinIndirectStats.mainSolidFirstInstance = 0u;

  tinIndirectStats.mainWireVertexCount = VERTS_PER_WIRE_CLUSTER;
  atomicStore(&tinIndirectStats.mainWireInstanceCount, 0u);
  tinIndirectStats.mainWireFirstVertex = 0u;
  tinIndirectStats.mainWireFirstInstance = 0u;

  tinIndirectStats.postSolidVertexCount = VERTS_PER_SOLID_CLUSTER;
  atomicStore(&tinIndirectStats.postSolidInstanceCount, 0u);
  tinIndirectStats.postSolidFirstVertex = 0u;
  tinIndirectStats.postSolidFirstInstance = 0u;

  tinIndirectStats.postWireVertexCount = VERTS_PER_WIRE_CLUSTER;
  atomicStore(&tinIndirectStats.postWireInstanceCount, 0u);
  tinIndirectStats.postWireFirstVertex = 0u;
  tinIndirectStats.postWireFirstInstance = 0u;

  atomicStore(&tinIndirectStats.postDispatchWgX, 0u);
  tinIndirectStats.postDispatchWgY = 1u;
  tinIndirectStats.postDispatchWgZ = 1u;
  atomicStore(&tinIndirectStats.occludedCandidateCount, 0u);

  atomicStore(&tinIndirectStats.visibleMain, 0u);
  atomicStore(&tinIndirectStats.visiblePost, 0u);
  atomicStore(&tinIndirectStats.culledFrustum, 0u);
  atomicStore(&tinIndirectStats.culledHorizon, 0u);
  atomicStore(&tinIndirectStats.culledBackface, 0u);
  atomicStore(&tinIndirectStats.culledOcclusion, 0u);
  atomicStore(&tinIndirectStats.totalTriangles, 0u);
  atomicStore(&tinIndirectStats.maxLevelUsed, 0u);
  atomicStore(&tinIndirectStats.queueOverflow, 0u);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let candidateCount = tinView.counts.x;
  if (idx >= candidateCount) {
    return;
  }

  let clusterId = tinCandidateIds[idx];
  let cluster = tinClusters[clusterId];
  let tileSlot = cluster.geomSpan.x;
  let tile = tinTiles[tileSlot];
  let triCount = cluster.geomSpan.w & 255u;
  let isSkirt = (cluster.geomSpan.w & 256u) != 0u;

  let bounds = tinComputeExpandedBounds(tile, cluster);
  if (bounds.allClipped != 0u) {
    atomicAdd(&tinIndirectStats.culledFrustum, 1u);
    return;
  }

  let tileRte = translateHighLowRelativeToEye(
    tile.anchorHighMinH.xyz,
    tile.anchorLowMaxH.xyz,
    tinView.cameraHigh.xyz,
    tinView.cameraLow.xyz
  );
  let cMid = tileRte + bounds.sphereCenterRel;
  let boundRadius = bounds.sphereRadius;

  // 1a) Fast Eye-relative 6-plane Bounding Sphere Frustum Culling.
  for (var pIdx: u32 = 0u; pIdx < 6u; pIdx = pIdx + 1u) {
    let plane = tinView.frustumPlanes[pIdx];
    if (dot(plane.xyz, cMid) + plane.w < -boundRadius) {
      atomicAdd(&tinIndirectStats.culledFrustum, 1u);
      return;
    }
  }

  // 1b) Tight 8-corner ENU OBB Clip-Space Frustum Culling.
  let curOrigin = tinView.relativeViewProjection * vec4<f32>(tileRte, 1.0);
  let curCol0 = tinView.relativeViewProjection * vec4<f32>(tile.eastRef.xyz, 0.0);
  let curCol1 = tinView.relativeViewProjection * vec4<f32>(tile.northRef.xyz, 0.0);
  let curCol2 = tinView.relativeViewProjection * vec4<f32>(tile.upRef.xyz, 0.0);
  if (!testBoxFrustumOnly(bounds.enuMin, bounds.enuMax, curOrigin, curCol0, curCol1, curCol2)) {
    atomicAdd(&tinIndirectStats.culledFrustum, 1u);
    return;
  }

  // 2) Conservative Ellipsoid-Scaled GPU Horizon Culling (using shrunk occlusion ellipsoid radii).
  let vcMagSqMinus1 = tinView.cameraScaled.w;
  if (vcMagSqMinus1 > 0.0001 && boundRadius < 400000.0) {
    let highestPt = cMid + tile.upRef.xyz * (boundRadius * 1.1 + 50.0);
    let vt = highestPt * tinView.ellipsoidInvRadii.xyz;
    let vtDotVc = -dot(vt, tinView.cameraScaled.xyz);
    if (vtDotVc > vcMagSqMinus1) {
      let vtMagSq = dot(vt, vt);
      if (vtMagSq > 1.0e-12 && (vtDotVc * vtDotVc) / vtMagSq > vcMagSqMinus1) {
        atomicAdd(&tinIndirectStats.culledHorizon, 1u);
        return;
      }
    }
  }

  // 3) Conservative Normal-Cone Backface Cluster Culling (bypassed when deformed/exaggerated or skirt).
  let coneCutoff = cluster.normalCone.w;
  if (!isSkirt && bounds.deformed == 0u && coneCutoff < 0.99) {
    let isOrtho = tinView.counts.w != 0u;
    if (isOrtho) {
      let camFwd = vec3<f32>(tinView.cameraHigh.w, tinView.cameraLow.w, tinView.ellipsoidInvRadii.w);
      if (dot(camFwd, cluster.normalCone.xyz) > coneCutoff) {
        atomicAdd(&tinIndirectStats.culledBackface, 1u);
        return;
      }
    } else {
      let dist = length(cMid);
      if (dist > boundRadius && dot(cMid, cluster.normalCone.xyz) > dist * coneCutoff + boundRadius) {
        atomicAdd(&tinIndirectStats.culledBackface, 1u);
        return;
      }
    }
  }

  // 4) Pass 1 (Main) Reverse-Z History HZB Occlusion Test.
  if (tinView.counts.z != 0u) {
    if (
      tinIsEnuObbOccluded(
        tile,
        bounds.enuMin,
        bounds.enuMax,
        tinView.prevRelativeViewProjection,
        tinView.prevCameraHigh.xyz,
        tinView.prevCameraLow.xyz
      )
    ) {
      let occIdx = atomicAdd(&tinIndirectStats.occludedCandidateCount, 1u);
      if (occIdx < MAX_VISIBLE_TIN_CLUSTERS) {
        tinOccludedIds[occIdx] = clusterId;
        atomicMax(&tinIndirectStats.postDispatchWgX, (occIdx + 64u) / 64u);
        return;
      }
    }
  }

  let visIdx = atomicAdd(&tinIndirectStats.visibleMain, 1u);
  if (visIdx < MAX_VISIBLE_TIN_CLUSTERS) {
    tinVisibleIds[visIdx] = clusterId;
    atomicAdd(&tinIndirectStats.mainSolidInstanceCount, 1u);
    atomicAdd(&tinIndirectStats.mainWireInstanceCount, 1u);
    atomicAdd(&tinIndirectStats.totalTriangles, triCount);
    atomicMax(&tinIndirectStats.maxLevelUsed, cluster.metaInfo.y);
  } else {
    atomicAdd(&tinIndirectStats.queueOverflow, 1u);
  }
}

@compute @workgroup_size(64)
fn cullPost(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let occCount = min(atomicLoad(&tinIndirectStats.occludedCandidateCount), MAX_VISIBLE_TIN_CLUSTERS);
  if (idx >= occCount) {
    return;
  }

  let clusterId = tinOccludedIds[idx];
  let cluster = tinClusters[clusterId];
  let tile = tinTiles[cluster.geomSpan.x];
  let triCount = cluster.geomSpan.w & 255u;
  let bounds = tinComputeExpandedBounds(tile, cluster);

  if (
    tinIsEnuObbOccluded(
      tile,
      bounds.enuMin,
      bounds.enuMax,
      tinView.relativeViewProjection,
      tinView.cameraHigh.xyz,
      tinView.cameraLow.xyz
    )
  ) {
    atomicAdd(&tinIndirectStats.culledOcclusion, 1u);
    return;
  }

  let visIdx = atomicAdd(&tinIndirectStats.visiblePost, 1u);
  if (visIdx < MAX_VISIBLE_TIN_CLUSTERS) {
    tinVisibleIds[visIdx] = clusterId;
    atomicAdd(&tinIndirectStats.postSolidInstanceCount, 1u);
    atomicAdd(&tinIndirectStats.postWireInstanceCount, 1u);
    atomicAdd(&tinIndirectStats.totalTriangles, triCount);
    atomicMax(&tinIndirectStats.maxLevelUsed, cluster.metaInfo.y);
  } else {
    atomicAdd(&tinIndirectStats.queueOverflow, 1u);
  }
}
