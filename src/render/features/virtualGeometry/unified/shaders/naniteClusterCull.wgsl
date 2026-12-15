// Cluster-level monotonic LOD + frustum + Two-Pass Reverse-Z HZB culling & bin counting (WebGPU 1.0 Core).
// Prepended with naniteHzbSample.wgsl (which uses binding 8 pyramid).
struct CullFrame {
  baseCamHighNear: vec4f,
  baseCamLowScale: vec4f,
  forwardBudget: vec4f,
  planes: array<vec4f, 6>,
  hzbRelativeVP: mat4x4f,
  hzbCamHigh: vec4f,
  hzbCamLow: vec4f,
  currRelativeVP: mat4x4f,
  currCamHigh: vec4f,
  currCamLow: vec4f,
  counts0: vec4u,
  counts1: vec4u,
  sceneBases: vec4u,
  stateBases: vec4u,
  arenaOffsets: vec4u,
  arenaOffsets2: vec4u,
  hzbDims: array<vec4u, 4>,
  // x: outlineRefsWord, y: maxOutlineClusters, z: fallbackExpandMeters (f32 bits), w: reserved
  outlineInfo: vec4u,
  // xyz: explodeOrigin - baseCam (meters), w: layerHeightScale
  explodeOrigin: vec4f,
  // xyz: explodeUp (unit), w: progress [0..1]
  explodeUp: vec4f,
  // x: radiusMeters, y: spinRadians, z: targetScale, w: manualExpandMeters
  explodeSpec: vec4f,
  // x: flags (bit0=explodeEnabled), y: mode (0=radial,1=layered,2=spiral), z/w: reserved
  explodeFlags: vec4u,
}

struct ClusterRecord {
  aabbMin: vec3f,
  chunkWordOffset: u32,
  aabbMax: vec3f,
  packedBankCounts: u32,
  ownerPageSlot: u32,
  pageLocalCluster: u32,
  reserved0: u32,
  reserved1: u32,
}

struct VisibleInstancesRead {
  header: array<u32, 16>,
  data: array<u32>,
}

struct WorkArena {
  header: array<atomic<u32>, 32>,
  data: array<u32>,
}

@group(0) @binding(0) var<uniform> cf: CullFrame;
@group(0) @binding(1) var<storage, read> visibleInstances: VisibleInstancesRead;
@group(0) @binding(2) var<storage, read> staticScene: array<u32>;
@group(0) @binding(3) var<storage, read> residencyData: array<u32>;
@group(0) @binding(4) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(5) var<storage, read_write> workArena: WorkArena;
@group(0) @binding(6) var<storage, read_write> hzbState: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read_write> selectionState: array<atomic<u32>>;
@group(0) @binding(8) var pyramid: texture_2d<f32>;
@group(0) @binding(9) var<storage, read> featureStyleArena: array<u32>;

struct ClusterFeatureMat {
  r0: vec4f,
  r1: vec4f,
  r2: vec4f,
  // bit0: valid, bit1: prevSameAsCurr
  mask: u32,
}

fn tryLoadConstantClusterMatrix(
  instFlags: u32,
  headerWord: u32,
  featureMeta: u32,
  usePrev: bool
) -> ClusterFeatureMat {
  let emptyMat = ClusterFeatureMat(
    vec4f(1.0, 0.0, 0.0, 0.0),
    vec4f(0.0, 1.0, 0.0, 0.0),
    vec4f(0.0, 0.0, 1.0, 0.0),
    0u
  );
  // Only exact for mode 0 (single-feature constant clusters, bit31=1, bits30..29=0).
  if ((instFlags & 128u) == 0u || headerWord == 0u || (featureMeta & 0xe0000000u) != 0x80000000u) {
    return emptyMat;
  }
  let localId = featureMeta & 0x1fffffffu;
  if (localId == 0x1fffffffu) {
    return emptyMat;
  }
  let matBase = featureStyleArena[headerWord + 1u];
  if (matBase == 0u) {
    return emptyMat;
  }
  let hdrFlags = featureStyleArena[matBase];
  let matLocalCount = featureStyleArena[matBase + 1u];
  if (localId >= matLocalCount) {
    return emptyMat;
  }
  let prevValid = (hdrFlags & 2u) != 0u;
  if (usePrev && !prevValid) {
    return emptyMat;
  }
  let currParity = hdrFlags & 1u;
  let parity = select(currParity, currParity ^ 1u, usePrev);
  let mOff = matBase + 4u + localId * 24u + parity * 12u;
  let r0 = vec4f(
    bitcast<f32>(featureStyleArena[mOff]),
    bitcast<f32>(featureStyleArena[mOff + 1u]),
    bitcast<f32>(featureStyleArena[mOff + 2u]),
    bitcast<f32>(featureStyleArena[mOff + 3u])
  );
  let r1 = vec4f(
    bitcast<f32>(featureStyleArena[mOff + 4u]),
    bitcast<f32>(featureStyleArena[mOff + 5u]),
    bitcast<f32>(featureStyleArena[mOff + 6u]),
    bitcast<f32>(featureStyleArena[mOff + 7u])
  );
  let r2 = vec4f(
    bitcast<f32>(featureStyleArena[mOff + 8u]),
    bitcast<f32>(featureStyleArena[mOff + 9u]),
    bitcast<f32>(featureStyleArena[mOff + 10u]),
    bitcast<f32>(featureStyleArena[mOff + 11u])
  );
  let prevSame = (hdrFlags & 4u) != 0u;
  return ClusterFeatureMat(r0, r1, r2, 1u | select(0u, 2u, prevSame));
}

// Strict upper bound on the spectral norm (largest singular value) of a 3x3 linear matrix:
// sigma_max(A) <= min(||A||_F, sqrt(||A||_1 * ||A||_inf)).
fn matrix3MaxScaleUpperBound(r0: vec3f, r1: vec3f, r2: vec3f) -> f32 {
  let a0 = abs(r0);
  let a1 = abs(r1);
  let a2 = abs(r2);
  let normInf = max(a0.x + a0.y + a0.z, max(a1.x + a1.y + a1.z, a2.x + a2.y + a2.z));
  let cSums = a0 + a1 + a2;
  let norm1 = max(cSums.x, max(cSums.y, cSums.z));
  let frob = sqrt(dot(r0, r0) + dot(r1, r1) + dot(r2, r2));
  return min(frob, sqrt(norm1 * normInf));
}

fn transformClusterAabb(
  m: ClusterFeatureMat,
  lo: vec3f,
  hi: vec3f,
  outLo: ptr<function, vec3f>,
  outHi: ptr<function, vec3f>
) {
  let c = 0.5 * (lo + hi);
  let e = 0.5 * (hi - lo);
  let c4 = vec4f(c, 1.0);
  let tc = vec3f(dot(m.r0, c4), dot(m.r1, c4), dot(m.r2, c4));
  let te = vec3f(dot(abs(m.r0.xyz), e), dot(abs(m.r1.xyz), e), dot(abs(m.r2.xyz), e));
  *outLo = tc - te;
  *outHi = tc + te;
}

var<workgroup> wgTriTotals: array<atomic<u32>, 5>;
var<workgroup> wgAccMask: array<atomic<u32>, 2>;
var<workgroup> wgPostMask: array<atomic<u32>, 2>;
var<workgroup> wgGlassMask: array<atomic<u32>, 2>;
var<workgroup> wgOutlineMask: array<atomic<u32>, 2>;
var<workgroup> wgAccBase: u32;
var<workgroup> wgPostBase: u32;
var<workgroup> wgGlassBase: u32;
var<workgroup> wgOutlineBase: u32;

fn sFloat(wordIdx: u32) -> f32 {
  return bitcast<f32>(staticScene[wordIdx]);
}

fn vVec4(base: u32) -> vec4f {
  return vec4f(
    bitcast<f32>(visibleInstances.data[base]),
    bitcast<f32>(visibleInstances.data[base + 1u]),
    bitcast<f32>(visibleInstances.data[base + 2u]),
    bitcast<f32>(visibleInstances.data[base + 3u])
  );
}

fn initWgStats(lane: u32) {
  if (lane < 5u) {
    atomicStore(&wgTriTotals[lane], 0u);
  }
  if (lane < 2u) {
    atomicStore(&wgAccMask[lane], 0u);
    atomicStore(&wgPostMask[lane], 0u);
    atomicStore(&wgGlassMask[lane], 0u);
    atomicStore(&wgOutlineMask[lane], 0u);
  }
  workgroupBarrier();
}

fn flushWgTriTotals(lane: u32) {
  if (lane < 5u) {
    let v = atomicLoad(&wgTriTotals[lane]);
    if (v != 0u) {
      atomicAdd(&hzbState[8u + lane], v);
    }
  }
}

fn ballotPrefix64(mask0: u32, mask1: u32, lane: u32) -> u32 {
  let c0 = countOneBits(mask0);
  let bit = lane & 31u;
  let below = select(0u, (1u << bit) - 1u, bit != 0u);
  if (lane < 32u) {
    return countOneBits(mask0 & below);
  }
  return c0 + countOneBits(mask1 & below);
}

fn computeClusterBin(rec: ClusterRecord, cullMode: u32) -> u32 {
  let bank = rec.packedBankCounts & 0xffu;
  let triBand = (rec.packedBankCounts >> 19u) & 0x3u;
  return bank * 9u + (cullMode & 3u) * 3u + triBand;
}

fn evalClusterLodVisible(
  visInstIdx: u32,
  localCluster: u32,
  outPage: ptr<function, u32>,
  outClusterSlot: ptr<function, u32>
) -> bool {
  let instBase = visInstIdx * 52u;
  let resSlot = visibleInstances.data[instBase + 47u];
  let rBase = resSlot * 24u;
  let clusterSlotBase = staticScene[rBase + 14u];
  let slot = residencyData[clusterSlotBase + localCluster];
  if (slot == 0xffffffffu) {
    return false;
  }

  let relAnchor = vVec4(instBase + 32u);
  let rotCol0 = vVec4(instBase + 36u);
  let rotCol1 = vVec4(instBase + 40u);
  let rotCol2 = vVec4(instBase + 44u);
  let cBase = cf.sceneBases.x + staticScene[rBase + 6u] + localCluster * 8u;
  let instFlagsLod = visibleInstances.data[instBase + 50u];
  let hasTransformLod = (instFlagsLod & 128u) != 0u;
  let hasExplodeLod = (instFlagsLod & 256u) != 0u && (cf.explodeFlags.x & 1u) != 0u && cf.explodeUp.w > 1e-5;
  let localSphereC = vec3f(sFloat(cBase), sFloat(cBase + 1u), sFloat(cBase + 2u));
  let localSphereR = sFloat(cBase + 3u);
  let rawCs = vec4f(
    relAnchor.xyz +
      rotCol0.xyz * localSphereC.x +
      rotCol1.xyz * localSphereC.y +
      rotCol2.xyz * localSphereC.z,
    localSphereR * relAnchor.w
  );
  var cullSphere = rawCs;
  var lodSphere = rawCs;
  var skipSpherePlaneTest = false;
  if (hasTransformLod) {
    let headerWordLod = visibleInstances.data[instBase + 51u];
    let recLod = clusterDirectory[slot];
    let mExact = tryLoadConstantClusterMatrix(instFlagsLod, headerWordLod, recLod.reserved0, false);
    if ((mExact.mask & 1u) != 0u) {
      let c4 = vec4f(localSphereC, 1.0);
      let tc = vec3f(dot(mExact.r0, c4), dot(mExact.r1, c4), dot(mExact.r2, c4));
      let exactScaleUpper = matrix3MaxScaleUpperBound(mExact.r0.xyz, mExact.r1.xyz, mExact.r2.xyz);
      cullSphere = vec4f(
        relAnchor.xyz + rotCol0.xyz * tc.x + rotCol1.xyz * tc.y + rotCol2.xyz * tc.z,
        localSphereR * max(exactScaleUpper, 1e-4) * relAnchor.w
      );
    } else if (hasExplodeLod) {
      let instLoC = vec3f(sFloat(rBase + 16u), sFloat(rBase + 17u), sFloat(rBase + 18u));
      let instHiC = vec3f(sFloat(rBase + 19u), sFloat(rBase + 20u), sFloat(rBase + 21u));
      if (all(instLoC <= instHiC)) {
        let geomHalfC = unpackGeomMaxHalf(staticScene[rBase + 22u], staticScene[rBase + 23u]);
        let featHalfLocalC = select(
          0.5 * (instHiC - instLoC),
          min(0.5 * (instHiC - instLoC), geomHalfC.xyz),
          geomHalfC.w > 0.5
        );
        let instHVC = computeBoxHorizVertSpan(
          featHalfLocalC,
          cf.explodeUp.xyz,
          rotCol0.xyz,
          rotCol1.xyz,
          rotCol2.xyz
        );
        let envC = computeExplodeWorldEnvelope(
          rawCs.xyz,
          rawCs.w,
          instHVC.x,
          instHVC.y,
          cf.explodeOrigin,
          cf.explodeUp,
          cf.explodeSpec,
          cf.explodeFlags,
          bitcast<f32>(cf.outlineInfo.z)
        );
        cullSphere = vec4f(rawCs.xyz + envC.xyz, rawCs.w + envC.w);
      } else {
        skipSpherePlaneTest = true;
      }
    } else if ((cf.explodeFlags.x & 4u) != 0u) {
      skipSpherePlaneTest = true;
    } else {
      let manualExpand = max(cf.explodeSpec.w, bitcast<f32>(cf.outlineInfo.z));
      cullSphere = vec4f(rawCs.xyz, rawCs.w + manualExpand);
    }
    if (hasExplodeLod) {
      let instLoL = vec3f(sFloat(rBase + 16u), sFloat(rBase + 17u), sFloat(rBase + 18u));
      let instHiL = vec3f(sFloat(rBase + 19u), sFloat(rBase + 20u), sFloat(rBase + 21u));
      let instLocalCenterL = select(vec3f(0.0), 0.5 * (instLoL + instHiL), all(instLoL <= instHiL));
      let instCenterWorldL =
        relAnchor.xyz +
        rotCol0.xyz * instLocalCenterL.x +
        rotCol1.xyz * instLocalCenterL.y +
        rotCol2.xyz * instLocalCenterL.z;
      lodSphere = computeExplodeLodSphere(
        rawCs,
        instCenterWorldL,
        cf.explodeOrigin,
        cf.explodeUp,
        cf.explodeSpec,
        cf.explodeFlags
      );
    }
  }
  if (!skipSpherePlaneTest && !isSphereVisiblePlanes(cf.planes, cullSphere)) {
    return false;
  }
  let streamingLeafBase = staticScene[rBase + 13u];
  let isLeaf = (residencyData[streamingLeafBase + (localCluster >> 5u)] & (1u << (localCluster & 31u))) != 0u;
  let ortho = (cf.sceneBases.w & 1u) != 0u;
  let effectiveScale = max(cf.baseCamLowScale.w * rotCol0.w, 1e-12);
  let useIsotropicLod = hasTransformLod && !hasExplodeLod;
  let edgeX = select(
    projectedEdgeScales(lodSphere, cf.baseCamHighNear.w, cf.forwardBudget.xyz, ortho).x,
    projectedEdgeScalesIsotropic(lodSphere, cf.baseCamHighNear.w, ortho).x,
    useIsotropicLod
  );
  if (!isLeaf && !(edgeX > effectiveScale * sFloat(cBase + 4u))) {
    return false;
  }
  *outPage = staticScene[cBase + 5u];
  *outClusterSlot = slot;
  return true;
}

fn resolvePrevalidatedPostCluster(
  visInstIdx: u32,
  localCluster: u32,
  outPage: ptr<function, u32>,
  outClusterSlot: ptr<function, u32>
) -> bool {
  let instBase = visInstIdx * 52u;
  let resSlot = visibleInstances.data[instBase + 47u];
  let rBase = resSlot * 24u;
  let clusterSlotBase = staticScene[rBase + 14u];
  let slot = residencyData[clusterSlotBase + localCluster];
  if (slot == 0xffffffffu) {
    return false;
  }
  let cBase = cf.sceneBases.x + staticScene[rBase + 6u] + localCluster * 8u;
  *outPage = staticScene[cBase + 5u];
  *outClusterSlot = slot;
  return true;
}

fn markResidentAndHistory(instBase: u32, pg: u32, localCluster: u32) -> u32 {
  let flags = cf.sceneBases.w;
  if ((flags & 64u) != 0u) {
    let reqAbsBase = cf.stateBases.x + visibleInstances.data[instBase + 48u];
    atomicOr(&selectionState[reqAbsBase + (pg >> 4u)], 2u << ((pg & 15u) * 2u));
  }
  let wIdx = localCluster >> 5u;
  let cBit = 1u << (localCluster & 31u);
  let histRel = visibleInstances.data[instBase + 49u];
  var wasPrev = false;
  if ((flags & 8u) != 0u) {
    wasPrev = (atomicLoad(&selectionState[cf.stateBases.y + histRel + wIdx]) & cBit) != 0u;
  }
  if ((flags & 16u) != 0u) {
    atomicOr(&selectionState[cf.stateBases.z + histRel + wIdx], cBit);
  }
  return select(0x80000000u, 0u, wasPrev);
}

@compute @workgroup_size(64)
fn cullClustersMain(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let candCount = min(atomicLoad(&workArena.header[3u]), cf.counts1.y);
  initWgStats(lane);

  let idx = (wid.y * numGroups.x + wid.x) * 64u + lane;
  var acceptOpaque = false;
  var acceptPost = false;
  var acceptGlass = false;
  var acceptOutline = false;
  var packedX = 0u;
  var packedY = 0u;
  var glassPackedX = 0u;
  var glassPackedY = 0u;
  var outlinePackedX = 0u;
  var outlinePackedY = 0u;
  var acceptBin = 0u;
  var acceptTri = 0u;
  var glassTri = 0u;
  var candVisInst = 0u;
  var candLocalCluster = 0u;
  var candInstBase = 0u;
  var candPg = 0u;

  if (idx < candCount) {
    let cWord = cf.arenaOffsets.x + idx * 2u;
    let visInstIdx = workArena.data[cWord];
    let localCluster = workArena.data[cWord + 1u];
    var pg = 0u;
    var clusterSlot = 0u;
    if (evalClusterLodVisible(visInstIdx, localCluster, &pg, &clusterSlot)) {
      let instBase = visInstIdx * 52u;
      let instFlags = visibleInstances.data[instBase + 50u];
      let cullMode = instFlags & 3u;
      let isBlend = (instFlags & 4u) != 0u;
      let isAlphaZero = (instFlags & 8u) != 0u;
      let isMixed = (instFlags & 16u) != 0u;
      let hasOutline = (instFlags & 32u) != 0u;
      let hasFeatureTransform = (instFlags & 128u) != 0u;
      let hasExplodeTransform = (instFlags & 256u) != 0u && (cf.explodeFlags.x & 1u) != 0u && cf.explodeUp.w > 1e-5;
      let headerWord = visibleInstances.data[instBase + 51u];
      let rec = clusterDirectory[clusterSlot];
      let triCount = (rec.packedBankCounts >> 8u) & 0xffu;

      let wantsGlass = (isBlend || isMixed) && (cf.sceneBases.w & 4u) != 0u && (!isAlphaZero || isMixed);
      let wantsOpaque = (!isBlend || isMixed) && (!isAlphaZero || isMixed);
      let wantsOutline = (cf.sceneBases.w & 128u) != 0u && hasOutline;

      var cMin = rec.aabbMin;
      var cMax = rec.aabbMax;
      let currOrigin = vVec4(instBase);
      let currCol0 = vVec4(instBase + 4u);
      let currCol1 = vVec4(instBase + 8u);
      let currCol2 = vVec4(instBase + 12u);
      var exactMat = ClusterFeatureMat(
        vec4f(1.0, 0.0, 0.0, 0.0),
        vec4f(0.0, 1.0, 0.0, 0.0),
        vec4f(0.0, 0.0, 1.0, 0.0),
        0u
      );
      var useExplodedBox = false;
      var skipMixedClusterFrustum = false;
      if (hasFeatureTransform) {
        exactMat = tryLoadConstantClusterMatrix(instFlags, headerWord, rec.reserved0, false);
        if ((exactMat.mask & 1u) != 0u) {
          transformClusterAabb(exactMat, rec.aabbMin, rec.aabbMax, &cMin, &cMax);
        } else if (hasExplodeTransform) {
          useExplodedBox = true;
        } else if ((cf.explodeFlags.x & 4u) != 0u) {
          skipMixedClusterFrustum = true;
        } else if (all(cMin <= cMax)) {
          let rotCol0C = vVec4(instBase + 36u);
          let safeMinScale = max(rotCol0C.w, 1e-6);
          let manualPad = max(cf.explodeSpec.w, bitcast<f32>(cf.outlineInfo.z)) / safeMinScale;
          cMin -= vec3f(manualPad);
          cMax += vec3f(manualPad);
        }
      }

      var frustumVisible = true;
      if ((wantsOpaque || wantsOutline || wantsGlass) && !skipMixedClusterFrustum) {
        if (useExplodedBox) {
          let resSlotC = visibleInstances.data[instBase + 47u];
          let rBaseC = resSlotC * 24u;
          let instLoC = vec3f(sFloat(rBaseC + 16u), sFloat(rBaseC + 17u), sFloat(rBaseC + 18u));
          let instHiC = vec3f(sFloat(rBaseC + 19u), sFloat(rBaseC + 20u), sFloat(rBaseC + 21u));
          let geomHalfC = unpackGeomMaxHalf(staticScene[rBaseC + 22u], staticScene[rBaseC + 23u]);
          let cLoOvC = select(vec3f(1.0), rec.aabbMin - geomHalfC.xyz, geomHalfC.w > 0.5);
          let cHiOvC = select(vec3f(-1.0), rec.aabbMax + geomHalfC.xyz, geomHalfC.w > 0.5);
          let relAnchorC = vVec4(instBase + 32u);
          let rotCol0C = vVec4(instBase + 36u);
          let rotCol1C = vVec4(instBase + 40u);
          let rotCol2C = vVec4(instBase + 44u);
          let currShiftC = (cf.baseCamHighNear.xyz - cf.currCamHigh.xyz) + (cf.baseCamLowScale.xyz - cf.currCamLow.xyz);
          let frustumBox = testExplodedBoxClipAndHzbTight(
            rec.aabbMin,
            rec.aabbMax,
            instLoC,
            instHiC,
            cLoOvC,
            cHiOvC,
            relAnchorC.xyz,
            rotCol0C.xyz,
            rotCol1C.xyz,
            rotCol2C.xyz,
            currShiftC,
            cf.currRelativeVP,
            cf.explodeOrigin,
            cf.explodeUp,
            cf.explodeSpec,
            cf.explodeFlags,
            false,
            true
          );
          frustumVisible = frustumBox.x == 0u;
        } else {
          let frustumBox = testBoxClipAndHzb(
            cMin,
            cMax,
            currOrigin,
            currCol0,
            currCol1,
            currCol2,
            false,
            true
          );
          frustumVisible = frustumBox.x == 0u;
        }
      }

      if (wantsOutline && frustumVisible) {
        let instanceId = bitcast<u32>(vVec4(instBase + 40u).w);
        acceptOutline = true;
        outlinePackedX = clusterSlot;
        outlinePackedY = instanceId;
        atomicOr(&wgOutlineMask[lane >> 5u], 1u << (lane & 31u));
      }

      if (wantsGlass && frustumVisible) {
        acceptGlass = true;
        glassPackedX = clusterSlot;
        glassPackedY = visInstIdx;
        candInstBase = instBase;
        candPg = pg;
        glassTri = triCount;
        atomicOr(&wgGlassMask[lane >> 5u], 1u << (lane & 31u));
      }

      if (wantsOpaque) {
        atomicAdd(&wgTriTotals[0u], triCount);
        if (frustumVisible) {
          var occluded = false;
          if ((cf.sceneBases.w & 2u) != 0u) {
            if (!hasFeatureTransform) {
              let hzbOrigin = vVec4(instBase + 16u);
              let hzbCol0 = vVec4(instBase + 20u);
              let hzbCol1 = vVec4(instBase + 24u);
              let hzbCol2 = vVec4(instBase + 28u);
              let hzbRes = testBoxClipAndHzb(
                rec.aabbMin,
                rec.aabbMax,
                hzbOrigin,
                hzbCol0,
                hzbCol1,
                hzbCol2,
                true,
                true
              );
              occluded = hzbRes.x != 0u || hzbRes.y != 0u;
            } else if ((exactMat.mask & 1u) != 0u) {
              var prevMin = cMin;
              var prevMax = cMax;
              var canHzb = (exactMat.mask & 2u) != 0u;
              if (!canHzb) {
                let prevMat = tryLoadConstantClusterMatrix(instFlags, headerWord, rec.reserved0, true);
                if ((prevMat.mask & 1u) != 0u) {
                  transformClusterAabb(prevMat, rec.aabbMin, rec.aabbMax, &prevMin, &prevMax);
                  canHzb = true;
                }
              }
              if (canHzb) {
                let hzbOrigin = vVec4(instBase + 16u);
                let hzbCol0 = vVec4(instBase + 20u);
                let hzbCol1 = vVec4(instBase + 24u);
                let hzbCol2 = vVec4(instBase + 28u);
                let hzbRes = testBoxClipAndHzb(
                  prevMin,
                  prevMax,
                  hzbOrigin,
                  hzbCol0,
                  hzbCol1,
                  hzbCol2,
                  true,
                  true
                );
                occluded = hzbRes.x != 0u || hzbRes.y != 0u;
              }
            }
          }
          if (occluded) {
            acceptPost = true;
            candVisInst = visInstIdx;
            candLocalCluster = localCluster;
            atomicOr(&wgPostMask[lane >> 5u], 1u << (lane & 31u));
          } else {
            let bin = computeClusterBin(rec, cullMode);
            if (bin < cf.counts0.y) {
              let newlyBit = markResidentAndHistory(instBase, pg, localCluster);
              let instanceId = bitcast<u32>(vVec4(instBase + 40u).w);
              acceptOpaque = true;
              packedX = clusterSlot | newlyBit;
              packedY = instanceId;
              acceptBin = bin;
              acceptTri = triCount;
              atomicOr(&wgAccMask[lane >> 5u], 1u << (lane & 31u));
            }
          }
        }
      }
    }
  }

  workgroupBarrier();

  let m0 = atomicLoad(&wgAccMask[0u]);
  let m1 = atomicLoad(&wgAccMask[1u]);
  let p0 = atomicLoad(&wgPostMask[0u]);
  let p1 = atomicLoad(&wgPostMask[1u]);
  let g0 = atomicLoad(&wgGlassMask[0u]);
  let g1 = atomicLoad(&wgGlassMask[1u]);
  let o0 = atomicLoad(&wgOutlineMask[0u]);
  let o1 = atomicLoad(&wgOutlineMask[1u]);

  if (lane == 0u) {
    var selUsed = 0u;
    var selOverflow = 0u;
    let accTotal = countOneBits(m0) + countOneBits(m1);
    if (accTotal > 0u) {
      let aBase = atomicAdd(&hzbState[0u], accTotal);
      wgAccBase = aBase;
      let writtenAcc = select(0u, min(accTotal, cf.counts0.w - aBase), aBase < cf.counts0.w);
      selUsed += writtenAcc;
      selOverflow += accTotal - writtenAcc;
    }
    let postTotal = countOneBits(p0) + countOneBits(p1);
    if (postTotal > 0u) {
      let pBase = atomicAdd(&workArena.header[7u], postTotal);
      wgPostBase = pBase;
      let writtenPost = select(0u, min(postTotal, cf.counts1.y - pBase), pBase < cf.counts1.y);
      if (writtenPost > 0u) {
        atomicAdd(&hzbState[1u], writtenPost);
      }
      let ovPost = postTotal - writtenPost;
      if (ovPost > 0u) {
        atomicAdd(&workArena.header[17u], ovPost);
      }
    }
    let glassTotal = countOneBits(g0) + countOneBits(g1);
    if (glassTotal > 0u) {
      let gBase = atomicAdd(&hzbState[2u], glassTotal);
      wgGlassBase = gBase;
      let writtenGlass = select(0u, min(glassTotal, cf.counts0.w - gBase), gBase < cf.counts0.w);
      selUsed += writtenGlass;
      selOverflow += glassTotal - writtenGlass;
    }
    let outlineTotal = countOneBits(o0) + countOneBits(o1);
    if (outlineTotal > 0u) {
      wgOutlineBase = atomicAdd(&hzbState[6u], outlineTotal);
    }
    if (selUsed > 0u) {
      atomicAdd(&selectionState[0u], selUsed);
    }
    if (selOverflow > 0u) {
      atomicAdd(&selectionState[1u], selOverflow);
    }
  }
  workgroupBarrier();

  if (acceptOpaque) {
    let slot = wgAccBase + ballotPrefix64(m0, m1, lane);
    if (slot < cf.counts0.w) {
      let aWord = cf.arenaOffsets2.x + slot * 2u;
      workArena.data[aWord] = packedX;
      workArena.data[aWord + 1u] = packedY;
      atomicAdd(&hzbState[16u + acceptBin], 1u);
      atomicAdd(&wgTriTotals[1u], acceptTri);
    }
  } else if (acceptPost) {
    let pSlot = wgPostBase + ballotPrefix64(p0, p1, lane);
    if (pSlot < cf.counts1.y) {
      let pWord = cf.arenaOffsets.y + pSlot * 2u;
      workArena.data[pWord] = candVisInst;
      workArena.data[pWord + 1u] = candLocalCluster | 0x80000000u;
    }
  }
  if (acceptGlass) {
    let gSlot = wgGlassBase + ballotPrefix64(g0, g1, lane);
    if (gSlot < cf.counts0.w) {
      let gWord = cf.arenaOffsets2.y + gSlot * 2u;
      workArena.data[gWord] = glassPackedX;
      workArena.data[gWord + 1u] = glassPackedY;
      if ((cf.sceneBases.w & 64u) != 0u) {
        let reqAbsBase = cf.stateBases.x + visibleInstances.data[candInstBase + 48u];
        atomicOr(&selectionState[reqAbsBase + (candPg >> 4u)], 2u << ((candPg & 15u) * 2u));
      }
      atomicAdd(&wgTriTotals[3u], glassTri);
    }
  }
  if (acceptOutline) {
    let oSlot = wgOutlineBase + ballotPrefix64(o0, o1, lane);
    if (oSlot < cf.outlineInfo.y) {
      let oWord = cf.outlineInfo.x + oSlot * 2u;
      workArena.data[oWord] = outlinePackedX;
      workArena.data[oWord + 1u] = outlinePackedY;
    }
  }

  workgroupBarrier();
  flushWgTriTotals(lane);
}

@compute @workgroup_size(64)
fn cullPostAndGlass(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(num_workgroups) numGroups: vec3u,
  @builtin(local_invocation_index) lane: u32
) {
  let postCandCount = min(atomicLoad(&workArena.header[7u]), cf.counts1.y);
  let hasGlass = (cf.sceneBases.w & 4u) != 0u;
  let glassCount = select(0u, min(atomicLoad(&hzbState[2u]), cf.counts0.w), hasGlass);
  initWgStats(lane);

  let idx = (wid.y * numGroups.x + wid.x) * 64u + lane;
  var acceptPost = false;
  var acceptGlass = false;
  var packedX = 0u;
  var packedY = 0u;
  var acceptBin = 0u;
  var acceptTri = 0u;

  if (idx < postCandCount) {
    let cWord = cf.arenaOffsets.y + idx * 2u;
    let visInstIdx = workArena.data[cWord];
    let rawLocal = workArena.data[cWord + 1u];
    let lodPassed = (rawLocal & 0x80000000u) != 0u;
    let localCluster = rawLocal & 0x7fffffffu;
    var pg = 0u;
    var clusterSlot = 0u;
    var valid = false;
    if (lodPassed) {
      valid = resolvePrevalidatedPostCluster(visInstIdx, localCluster, &pg, &clusterSlot);
    } else {
      valid = evalClusterLodVisible(visInstIdx, localCluster, &pg, &clusterSlot);
    }
    if (valid) {
      let instBase = visInstIdx * 52u;
      let instFlags = visibleInstances.data[instBase + 50u];
      if ((instFlags & 4u) == 0u || (instFlags & 16u) != 0u) {
        let rec = clusterDirectory[clusterSlot];
        let currOrigin = vVec4(instBase);
        let currCol0 = vVec4(instBase + 4u);
        let currCol1 = vVec4(instBase + 8u);
        let currCol2 = vVec4(instBase + 12u);
        var pMin = rec.aabbMin;
        var pMax = rec.aabbMax;
        var runPostHzb = true;
        if ((instFlags & 128u) != 0u) {
          let headerWordPost = visibleInstances.data[instBase + 51u];
          let mPost = tryLoadConstantClusterMatrix(instFlags, headerWordPost, rec.reserved0, false);
          if ((mPost.mask & 1u) != 0u) {
            transformClusterAabb(mPost, rec.aabbMin, rec.aabbMax, &pMin, &pMax);
          } else {
            runPostHzb = false;
          }
        }
        var postVisible = true;
        if (runPostHzb) {
          let hzbRes = testBoxClipAndHzb(
            pMin,
            pMax,
            currOrigin,
            currCol0,
            currCol1,
            currCol2,
            true,
            false
          );
          postVisible = hzbRes.y == 0u;
        }
        if (postVisible) {
          let bin = computeClusterBin(rec, instFlags & 3u);
          if (bin < cf.counts0.y) {
            let newlyBit = markResidentAndHistory(instBase, pg, localCluster);
            let instanceId = bitcast<u32>(vVec4(instBase + 40u).w);
            acceptPost = true;
            packedX = clusterSlot | newlyBit;
            packedY = instanceId;
            acceptBin = bin;
            acceptTri = (rec.packedBankCounts >> 8u) & 0xffu;
            atomicOr(&wgPostMask[lane >> 5u], 1u << (lane & 31u));
          }
        }
      }
    }
  } else if (idx < postCandCount + glassCount) {
    let gIdx = idx - postCandCount;
    let gWord = cf.arenaOffsets2.y + gIdx * 2u;
    let clusterSlot = workArena.data[gWord];
    let visInstIdx = workArena.data[gWord + 1u];
    let instBase = visInstIdx * 52u;
    let rec = clusterDirectory[clusterSlot];
    let currOrigin = vVec4(instBase);
    let currCol0 = vVec4(instBase + 4u);
    let currCol1 = vVec4(instBase + 8u);
    let currCol2 = vVec4(instBase + 12u);
    let gInstFlags = visibleInstances.data[instBase + 50u];
    let gHasTransform = (gInstFlags & 128u) != 0u;
    var gMin = rec.aabbMin;
    var gMax = rec.aabbMax;
    var runGlassHzb = !gHasTransform;
    if (gHasTransform) {
      let gHeaderWord = visibleInstances.data[instBase + 51u];
      let mGlass = tryLoadConstantClusterMatrix(gInstFlags, gHeaderWord, rec.reserved0, false);
      if ((mGlass.mask & 1u) != 0u) {
        transformClusterAabb(mGlass, rec.aabbMin, rec.aabbMax, &gMin, &gMax);
        runGlassHzb = true;
      }
    }
    var gVisible = true;
    if (runGlassHzb) {
      let hzbRes = testBoxClipAndHzb(
        gMin,
        gMax,
        currOrigin,
        currCol0,
        currCol1,
        currCol2,
        true,
        false
      );
      gVisible = hzbRes.y == 0u;
    }
    if (gVisible) {
      let cullMode = gInstFlags & 3u;
      let bin = computeClusterBin(rec, cullMode);
      if (bin < cf.counts0.y) {
        acceptGlass = true;
        packedX = clusterSlot;
        packedY = bitcast<u32>(vVec4(instBase + 40u).w);
        acceptBin = bin;
        acceptTri = (rec.packedBankCounts >> 8u) & 0xffu;
        atomicOr(&wgGlassMask[lane >> 5u], 1u << (lane & 31u));
      }
    }
  }

  workgroupBarrier();

  let p0 = atomicLoad(&wgPostMask[0u]);
  let p1 = atomicLoad(&wgPostMask[1u]);
  let g0 = atomicLoad(&wgGlassMask[0u]);
  let g1 = atomicLoad(&wgGlassMask[1u]);

  if (lane == 0u) {
    let postTotal = countOneBits(p0) + countOneBits(p1);
    if (postTotal > 0u) {
      let pBase = atomicAdd(&hzbState[3u], postTotal);
      wgPostBase = pBase;
      let writtenPost = select(0u, min(postTotal, cf.counts0.w - pBase), pBase < cf.counts0.w);
      if (writtenPost > 0u) {
        atomicAdd(&selectionState[0u], writtenPost);
      }
      let ovPost = postTotal - writtenPost;
      if (ovPost > 0u) {
        atomicAdd(&selectionState[1u], ovPost);
      }
    }
    let glassTotal = countOneBits(g0) + countOneBits(g1);
    if (glassTotal > 0u) {
      wgGlassBase = atomicAdd(&hzbState[4u], glassTotal);
    }
  }
  workgroupBarrier();

  if (acceptPost) {
    let slot = wgPostBase + ballotPrefix64(p0, p1, lane);
    if (slot < cf.counts0.w) {
      let aWord = cf.arenaOffsets2.x + slot * 2u;
      workArena.data[aWord] = packedX;
      workArena.data[aWord + 1u] = packedY;
      atomicAdd(&hzbState[16u + 2u * cf.counts0.z + acceptBin], 1u);
      atomicAdd(&wgTriTotals[2u], acceptTri);
    }
  } else if (acceptGlass) {
    let slot = wgGlassBase + ballotPrefix64(g0, g1, lane);
    if (slot < cf.counts0.w) {
      let aWord = cf.stateBases.w + slot * 2u;
      workArena.data[aWord] = packedX;
      workArena.data[aWord + 1u] = packedY;
      atomicAdd(&hzbState[16u + 4u * cf.counts0.z + acceptBin], 1u);
      atomicAdd(&wgTriTotals[4u], acceptTri);
    }
  }

  workgroupBarrier();
  flushWgTriTotals(lane);
}
