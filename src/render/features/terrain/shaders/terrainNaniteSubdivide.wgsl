// GPU-driven quadtree terrain subdivision with eye-relative frustum culling, horizon culling,
// Two-Pass Reverse-Z HZB occlusion culling (early subtree rejection + full-LOD Post recovery), and SSE leaf compaction.
// Prepended with translateHighLowRelativeToEye.wgsl + naniteHzbSample.wgsl + terrainNaniteCommon.wgsl.
// Uses 8 storage bindings (strictly within core WebGPU baseline limit of 8).

struct TerrainDispatchIndirectRead {
  workgroupsX: u32,
  workgroupsY: u32,
  workgroupsZ: u32,
  itemCount: u32,
}

struct TerrainDispatchIndirectWrite {
  workgroupsX: atomic<u32>,
  workgroupsY: u32,
  workgroupsZ: u32,
  itemCount: atomic<u32>,
}

struct TerrainIndirectAndStats {
  mainDrawIndexCount: u32,
  mainDrawInstanceCount: atomic<u32>,
  mainDrawFirstIndex: u32,
  mainDrawBaseVertex: i32,
  mainDrawFirstInstance: u32,
  padA0: u32,
  padA1: u32,
  padA2: u32,

  mainWireIndexCount: u32,
  mainWireInstanceCount: atomic<u32>,
  mainWireFirstIndex: u32,
  mainWireBaseVertex: i32,
  mainWireFirstInstance: u32,
  padB0: u32,
  padB1: u32,
  padB2: u32,

  postDrawIndexCount: u32,
  postDrawInstanceCount: atomic<u32>,
  postDrawFirstIndex: u32,
  postDrawBaseVertex: i32,
  postDrawFirstInstance: u32,
  padC0: u32,
  padC1: u32,
  padC2: u32,

  postWireIndexCount: u32,
  postWireInstanceCount: atomic<u32>,
  postWireFirstIndex: u32,
  postWireBaseVertex: i32,
  postWireFirstInstance: u32,
  padD0: u32,
  padD1: u32,
  padD2: u32,

  postDispatchWgX: atomic<u32>,
  postDispatchWgY: u32,
  postDispatchWgZ: u32,
  occludedCount: atomic<u32>,

  visibleMain: atomic<u32>,
  visiblePost: atomic<u32>,
  culledFrustum: atomic<u32>,
  culledHorizon: atomic<u32>,
  culledOcclusion: atomic<u32>,
  maxDepthUsed: atomic<u32>,
  queueOverflow: atomic<u32>,
  totalEvaluated: atomic<u32>,
  padS0: u32,
  padS1: u32,
  padS2: u32,
  padS3: u32,
}

const MAX_QUEUE_CAPACITY: u32 = 16384u;
const MAX_VISIBLE_CLUSTERS: u32 = 16384u;

@group(0) @binding(0) var<uniform> tnView: TerrainNaniteUniforms;
@group(0) @binding(1) var<storage, read> tnTiles: array<TerrainTileMeta>;
@group(0) @binding(2) var<storage, read> tnSrcQueue: array<TerrainPatchNode>;
@group(0) @binding(3) var<storage, read> tnSrcDispatch: TerrainDispatchIndirectRead;
@group(0) @binding(4) var<storage, read_write> tnDstQueue: array<TerrainPatchNode>;
@group(0) @binding(5) var<storage, read_write> tnDstDispatch: TerrainDispatchIndirectWrite;
@group(0) @binding(6) var<storage, read_write> tnVisiblePatches: array<TerrainPatchNode>;
@group(0) @binding(7) var<storage, read_write> tnIndirectStats: TerrainIndirectAndStats;
@group(0) @binding(8) var<storage, read_write> tnOccludedPatches: array<TerrainPatchNode>;
@group(0) @binding(9) var pyramid: texture_2d<f32>;
@group(0) @binding(10) var<uniform> tnMod: TerrainModifierUniforms;
@group(0) @binding(11) var tnModBounds: texture_2d_array<f32>;

// Test curved 8-corner patch prism against clip-space frustum and optional Reverse-Z HZB pyramid.
// Returns vec2u(outsideFrustum, occludedByHzb). Clamps viewport-border rects so Pass 2 recovers any rotation disocclusion.
fn tnTestPatchClipAndHzb(
  tileIdx: u32,
  p00: vec3<f32>,
  p10: vec3<f32>,
  p01: vec3<f32>,
  p11: vec3<f32>,
  u00: vec3<f32>,
  u10: vec3<f32>,
  u01: vec3<f32>,
  u11: vec3<f32>,
  loH: f32,
  hiH: f32,
  vp: mat4x4<f32>,
  camHigh: vec3<f32>,
  camLow: vec3<f32>,
  testHzb: bool
) -> vec2<u32> {
  let tileRte = translateHighLowRelativeToEye(
    tnTiles[tileIdx].anchorHighRefH.xyz,
    tnTiles[tileIdx].anchorLowErr.xyz,
    camHigh,
    camLow
  );
  var uvMin = vec2<f32>(1.0e30, 1.0e30);
  var uvMax = vec2<f32>(-1.0e30, -1.0e30);
  var nearest = 0.0;
  var crossesNear = false;
  var outCodes = 63u;

  let corners = array<vec3<f32>, 8>(
    tileRte + p00 + u00 * loH,
    tileRte + p10 + u10 * loH,
    tileRte + p01 + u01 * loH,
    tileRte + p11 + u11 * loH,
    tileRte + p00 + u00 * hiH,
    tileRte + p10 + u10 * hiH,
    tileRte + p01 + u01 * hiH,
    tileRte + p11 + u11 * hiH
  );

  for (var i: u32 = 0u; i < 8u; i = i + 1u) {
    let clip = vp * vec4<f32>(corners[i], 1.0);
    var code = 0u;
    if (clip.x < -clip.w) { code |= 1u; }
    if (clip.x > clip.w) { code |= 2u; }
    if (clip.y < -clip.w) { code |= 4u; }
    if (clip.y > clip.w) { code |= 8u; }
    if (clip.z < 0.0) { code |= 16u; }
    if (clip.z > clip.w) { code |= 32u; }
    outCodes &= code;
    if (clip.w <= 0.0 || clip.z >= clip.w) {
      crossesNear = true;
    } else {
      let invW = 1.0 / clip.w;
      let uv = (clip.xy * invW) * vec2<f32>(0.5, -0.5) + vec2<f32>(0.5, 0.5);
      uvMin = min(uvMin, uv);
      uvMax = max(uvMax, uv);
      nearest = max(nearest, clip.z * invW);
    }
  }

  if (outCodes != 0u) {
    return vec2<u32>(1u, 0u);
  }
  if (!testHzb || crossesNear) {
    return vec2<u32>(0u, 0u);
  }
  let guard = vec2<f32>(0.5, 0.5) / vec2<f32>(textureDimensions(pyramid, 0));
  let rect = vec4<f32>(uvMin - guard, uvMax + guard);
  if (rect.z < 0.0 || rect.x > 1.0 || rect.w < 0.0 || rect.y > 1.0) {
    return vec2<u32>(0u, 0u);
  }
  let bias = nearest + max(2.0e-6, nearest * 2.0e-5);
  return vec2<u32>(0u, select(0u, 1u, footprintOccludedFast(rect, bias)));
}

@compute @workgroup_size(1)
fn resetNextQueue(@builtin(global_invocation_id) gid: vec3<u32>) {
  if (gid.x == 0u) {
    atomicStore(&tnDstDispatch.workgroupsX, 0u);
    tnDstDispatch.workgroupsY = 1u;
    tnDstDispatch.workgroupsZ = 1u;
    atomicStore(&tnDstDispatch.itemCount, 0u);
  }
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let count = tnSrcDispatch.itemCount;
  if (idx >= count) {
    return;
  }
  atomicAdd(&tnIndirectStats.totalEvaluated, 1u);

  let node = tnSrcQueue[idx];
  let tileIdx = node.tileSlot;
  let px = node.patchX;
  let py = node.patchY;
  let depthLvl = node.packedDepthMorph & 255u;
  let isPost = tnView.hzbFlags.y != 0u;

  let invScale = 1.0 / f32(1u << depthLvl);
  let u0 = f32(px) * invScale;
  let v0 = f32(py) * invScale;
  let u1 = u0 + invScale;
  let v1 = v0 + invScale;
  let uMid = 0.5 * (u0 + u1);
  let vMid = 0.5 * (v0 + v1);

  // Tight min/max elevation over the 4x4 min-max blocks covered by this sub-patch (row 0 = north -> v = 1).
  let bx0 = min(3u, u32(floor(u0 * 4.0)));
  let bx1 = min(3u, u32(floor(max(u0, u1 - 0.0001) * 4.0)));
  let by0 = min(3u, u32(floor((1.0 - v1) * 4.0)));
  let by1 = min(3u, u32(floor(max(1.0 - v1, 1.0 - v0 - 0.0001) * 4.0)));
  var minH = 1.0e20;
  var maxH = -1.0e20;
  for (var by = by0; by <= by1; by = by + 1u) {
    for (var bx = bx0; bx <= bx1; bx = bx + 1u) {
      let mm = tnReadBlockMinMax(tileIdx, bx, by);
      minH = min(minH, mm.x);
      maxH = max(maxH, mm.y);
    }
  }
  // Query conservative multi-scale modification bounds pyramid (0 extra storage buffers).
  var hasEdit = false;
  var editBoost = 0.0;
  if (tnMod.counts.x > 0u) {
    let origHL = tnTileOriginHL(tileIdx);
    let spanRad = tnTileSpanRad(tileIdx);
    let mb = tmQueryBoundsPyramid(
      &tnMod,
      tnModBounds,
      origHL.x,
      origHL.y,
      origHL.z,
      origHL.w,
      spanRad.x,
      spanRad.y,
      u0,
      v0,
      u1,
      v1,
      minH,
      maxH
    );
    // Strict AND-reduced allClip with 2-texel safety guard: never chips clip hole edges.
    if (mb.w >= 0.99) {
      atomicAdd(&tnIndirectStats.culledFrustum, 1u);
      return;
    }
    minH = mb.x;
    maxH = mb.y;
    if (mb.z > 0.0) {
      hasEdit = true;
      editBoost = mb.z;
    }
  }
  // Apply vertical exaggeration to conservative [minH, maxH] before bounds/HZB/SSE evaluation.
  let exagMinA = tmApplyExaggeration(minH, &tnMod);
  let exagMaxB = tmApplyExaggeration(maxH, &tnMod);
  minH = min(exagMinA, exagMaxB);
  maxH = max(exagMinA, exagMaxB);

  // Include proportional micro-skirt drop scaled by max(1, exag) in conservative culling bounds.
  let skirtDrop = tnComputeSkirtDrop(tileIdx, invScale, tnMod.exagSea.x);
  let minHWithSkirt = minH - skirtDrop;
  let midH = 0.5 * (minHWithSkirt + maxH);
  let halfH = 0.5 * max(0.0, maxH - minHWithSkirt);

  // Evaluate 5 sample points (4 corners + center) in tile-local and eye-relative coordinates.
  let tileRte = translateHighLowRelativeToEye(
    tnTiles[tileIdx].anchorHighRefH.xyz,
    tnTiles[tileIdx].anchorLowErr.xyz,
    tnView.cameraHigh.xyz,
    tnView.cameraLow.xyz
  );
  let upMid = tnEvalGeodeticUp(tileIdx, uMid, vMid);
  let p00 = tnEvalSurfacePos(tileIdx, u0, v0);
  let p10 = tnEvalSurfacePos(tileIdx, u1, v0);
  let p01 = tnEvalSurfacePos(tileIdx, u0, v1);
  let p11 = tnEvalSurfacePos(tileIdx, u1, v1);
  let u00 = tnEvalGeodeticUp(tileIdx, u0, v0);
  let u10 = tnEvalGeodeticUp(tileIdx, u1, v0);
  let u01 = tnEvalGeodeticUp(tileIdx, u0, v1);
  let u11 = tnEvalGeodeticUp(tileIdx, u1, v1);

  let cMid = tileRte + tnEvalSurfacePos(tileIdx, uMid, vMid) + upMid * midH;
  let c00 = tileRte + p00 + u00 * midH;
  let c10 = tileRte + p10 + u10 * midH;
  let c01 = tileRte + p01 + u01 * midH;
  let c11 = tileRte + p11 + u11 * midH;

  let cornerRadius = max(
    max(length(c00 - cMid), length(c10 - cMid)),
    max(length(c01 - cMid), length(c11 - cMid))
  );
  let boundRadius = sqrt(cornerRadius * cornerRadius + halfH * halfH) + 4.0;

  // 1a) Fast GPU Frustum Culling against 6 eye-relative camera planes.
  for (var pIdx: u32 = 0u; pIdx < 6u; pIdx = pIdx + 1u) {
    let plane = tnView.frustumPlanes[pIdx];
    if (dot(plane.xyz, cMid) + plane.w < -boundRadius) {
      atomicAdd(&tnIndirectStats.culledFrustum, 1u);
      return;
    }
  }

  // Account for ellipsoid curvature bulge between the 4 corners and patch center (~R^2 / 2*EarthRadius),
  // plus skirt drop at the bottom bound so near-edge / upward views never false-cull visible skirts.
  let curvatureSag = max(2.0, cornerRadius * cornerRadius * 1.0e-7);
  let loH = minHWithSkirt - curvatureSag;
  let hiH = maxH + curvatureSag;
  let canHzb = tnView.hzbFlags.x != 0u && boundRadius < 400000.0;

  // 1b) Tight 8-corner clip-space frustum cull (and combined current-frame HZB test during Post recovery).
  var curClipHzb = vec2<u32>(0u, 0u);
  if (boundRadius < 400000.0) {
    curClipHzb = tnTestPatchClipAndHzb(
      tileIdx, p00, p10, p01, p11, u00, u10, u01, u11, loH, hiH,
      tnView.relativeViewProjection, tnView.cameraHigh.xyz, tnView.cameraLow.xyz,
      canHzb && isPost
    );
    if (curClipHzb.x != 0u) {
      atomicAdd(&tnIndirectStats.culledFrustum, 1u);
      return;
    }
  }

  // 2) Conservative GPU Horizon Culling in ellipsoid-scaled space (skip for hemisphere-scale root patches).
  let vcMagSqMinus1 = tnView.cameraScaled.w;
  if (vcMagSqMinus1 > 0.0001 && boundRadius < 400000.0) {
    let highestPt = cMid + upMid * (boundRadius * 1.1 + 50.0);
    let vt = highestPt * tnView.ellipsoidInvRadii.xyz;
    let vtDotVc = -dot(vt, tnView.cameraScaled.xyz);
    if (vtDotVc > vcMagSqMinus1) {
      let vtMagSq = dot(vt, vt);
      if (vtMagSq > 1.0e-12 && (vtDotVc * vtDotVc) / vtMagSq > vcMagSqMinus1) {
        atomicAdd(&tnIndirectStats.culledHorizon, 1u);
        return;
      }
    }
  }

  // 3) Two-Pass Reverse-Z HZB Occlusion Culling (early subtree rejection before child subdivision).
  if (canHzb) {
    var occluded = false;
    if (isPost) {
      occluded = curClipHzb.y != 0u;
    } else {
      let prevRes = tnTestPatchClipAndHzb(
        tileIdx, p00, p10, p01, p11, u00, u10, u01, u11, loH, hiH,
        tnView.prevRelativeViewProjection, tnView.prevCameraHigh.xyz, tnView.prevCameraLow.xyz,
        true
      );
      occluded = prevRes.y != 0u;
    }
    if (occluded) {
      if (isPost) {
        atomicAdd(&tnIndirectStats.culledOcclusion, 1u);
        return;
      }
      let occIdx = atomicAdd(&tnIndirectStats.occludedCount, 1u);
      if (occIdx < MAX_QUEUE_CAPACITY) {
        tnOccludedPatches[occIdx] = TerrainPatchNode(tileIdx, px, py, depthLvl);
        atomicMax(&tnIndirectStats.postDispatchWgX, (occIdx + 64u) / 64u);
        return;
      }
    }
  }

  // 4) GPU Screen-Space Triangle Edge Length, Relief-Adaptive SSE & Heightfield Nyquist Cap.
  let segs = tnView.lodParams.z;
  let patchWidthWorld = max(length(c10 - c00), length(c01 - c00));
  let triEdgeWorld = patchWidthWorld / max(1.0, segs);
  let distToSurface = max(1.0, length(cMid) - boundRadius);
  let isOrtho = tnView.hzbFlags.z != 0u;
  let projectedEdgePx = select(
    (triEdgeWorld * tnView.lodParams.x) / distToSurface,
    triEdgeWorld * tnView.lodParams.x,
    isOrtho
  );
  let targetPx = tnView.lodParams.y;
  let maxDepth = u32(tnView.lodParams.w);

  // Never over-subdivide past the tile's actual heightfield texel resolution, EXCEPT where active
  // high-resolution modification pages demand finer edge tessellation (unblocks Nyquist lock on edited areas).
  let rawTileGridSegs = f32(max(8u, tnTiles[tileIdx].atlasInfo.y - 1u));
  let tileGridSegs = select(rawTileGridSegs, max(rawTileGridSegs, 256.0), hasEdit);
  let currentTileSegs = segs * f32(1u << depthLvl);
  let hasMoreHeightData = currentTileSegs < tileGridSegs;

  // Relief factor: flat plains/valleys stay coarse (0.28x) while steep ridges & edited zones subdivide fully (1.0x).
  let baseReliefRatio = clamp((maxH - minH) / max(1.0, patchWidthWorld * 0.22), 0.0, 1.0);
  let reliefRatio = select(baseReliefRatio, max(baseReliefRatio, clamp(editBoost, 0.85, 1.0)), hasEdit);
  let effectiveErrorPx = projectedEdgePx * mix(0.28, 1.0, reliefRatio);

  if (hasMoreHeightData && effectiveErrorPx > targetPx && depthLvl < maxDepth) {
    let childDepth = depthLvl + 1u;
    let baseOut = atomicAdd(&tnDstDispatch.itemCount, 4u);
    if (baseOut + 4u <= MAX_QUEUE_CAPACITY) {
      let cx = px * 2u;
      let cy = py * 2u;
      tnDstQueue[baseOut + 0u] = TerrainPatchNode(tileIdx, cx, cy, childDepth);
      tnDstQueue[baseOut + 1u] = TerrainPatchNode(tileIdx, cx + 1u, cy, childDepth);
      tnDstQueue[baseOut + 2u] = TerrainPatchNode(tileIdx, cx, cy + 1u, childDepth);
      tnDstQueue[baseOut + 3u] = TerrainPatchNode(tileIdx, cx + 1u, cy + 1u, childDepth);
      let wgNeeded = (baseOut + 4u + 63u) / 64u;
      atomicMax(&tnDstDispatch.workgroupsX, wgNeeded);
      return;
    }
    atomicAdd(&tnIndirectStats.queueOverflow, 1u);
  }

  // Leaf cluster accepted: pack smooth CDLOD morph factor in [0, 1] as 16-bit fixed point in upper bits.
  let errRatio = effectiveErrorPx / max(0.01, targetPx);
  let morphRaw = clamp((0.80 - errRatio) / 0.28, 0.0, 1.0);
  let morphFixed = select(u32(morphRaw * 65535.0), 0u, depthLvl == 0u);
  let packedLeaf = depthLvl | (morphFixed << 8u);

  if (isPost) {
    let visIdx = atomicAdd(&tnIndirectStats.visiblePost, 1u);
    if (visIdx < MAX_VISIBLE_CLUSTERS) {
      tnVisiblePatches[visIdx] = TerrainPatchNode(tileIdx, px, py, packedLeaf);
      atomicAdd(&tnIndirectStats.postDrawInstanceCount, 1u);
      atomicAdd(&tnIndirectStats.postWireInstanceCount, 1u);
      atomicMax(&tnIndirectStats.maxDepthUsed, depthLvl);
    } else {
      atomicAdd(&tnIndirectStats.queueOverflow, 1u);
    }
  } else {
    let visIdx = atomicAdd(&tnIndirectStats.visibleMain, 1u);
    if (visIdx < MAX_VISIBLE_CLUSTERS) {
      tnVisiblePatches[visIdx] = TerrainPatchNode(tileIdx, px, py, packedLeaf);
      atomicAdd(&tnIndirectStats.mainDrawInstanceCount, 1u);
      atomicAdd(&tnIndirectStats.mainWireInstanceCount, 1u);
      atomicMax(&tnIndirectStats.maxDepthUsed, depthLvl);
    } else {
      atomicAdd(&tnIndirectStats.queueOverflow, 1u);
    }
  }
}
