// M3 16x16 Variable-Rate Rendering (VRR) Tile Classifier + Queue 0/1 Pixel Pre-Initializer.
// One @workgroup_size(8, 8) workgroup classifies one 16x16 internal cloud tile (each thread inspects
// a 2x2 sub-block) and compacts active tiles into DispatchIndirect buffers:
//   - Queue 0 (Skip): 100% occluded in front of cloud shell by Reverse-Z depth OR misses cloud shell
//     (NEVER culls by Weather Map R == 0; humilis puffs & advected lobes remain 100% conservative).
//   - Queue 1 (2x2 Bayer quarter-rate): 1 workgroup (8x8 = 64 rays) per 16x16 tile; classifier
//     pre-marks the 3 unsampled pixels per 2x2 block as LC_STATE_UNSAMPLED for 4-state resolve.
//   - Queue 2 (Full 1x1): 4 workgroups (256 rays) per 16x16 tile for history cuts, Partial
//     scene-clipped silhouettes, solar/lunar disc cone, fast camera pan, or disocclusion + 1-frame hysteresis.
// Requires: sceneDepthReconstruction.wgsl + scatteringUtils.wgsl + cloudSceneCommon.wgsl.

@group(1) @binding(0) var sceneDepth: texture_depth_2d;
@group(1) @binding(1) var prevDistTex: texture_2d<f32>;
@group(1) @binding(2) var prevCompleteTex: texture_2d<f32>;

@group(2) @binding(0) var lcColorOut: texture_storage_2d<rgba16float, write>;
@group(2) @binding(1) var lcDistOut: texture_storage_2d<r32float, write>;
@group(2) @binding(2) var lcCompleteOut: texture_storage_2d<rgba8unorm, write>;

struct LcIndirectArgs {
  q1aX: atomic<u32>,
  q1aY: u32,
  q1aZ: u32,
  q1bX: atomic<u32>,
  q1bY: u32,
  q1bZ: u32,
  q2X: atomic<u32>,
  q2Y: u32,
  q2Z: u32,
  q1aNearX: atomic<u32>,
  q1aNearY: u32,
  q1aNearZ: u32,
  q1bNearX: atomic<u32>,
  q1bNearY: u32,
  q1bNearZ: u32,
};

@group(3) @binding(0) var<storage, read_write> lcIndirect: LcIndirectArgs;
@group(3) @binding(1) var<storage, read_write> lcQueue1Tiles: array<u32>;
@group(3) @binding(2) var<storage, read_write> lcQueue2Tiles: array<u32>;
@group(3) @binding(3) var<storage, read_write> lcTileState: array<u32>;
/* CLOUD_CLASSIFY_DIAG_BINDING */

override lcTier: u32 = 1u;
override lcHalfTilesY: u32 = 1u;
override lcHalfTileCap: u32 = 1u;
override lcSplitNearQ1: u32 = 0u;
override lcRequireShortNear: u32 = 0u;

var<workgroup> wgFlags: atomic<u32>;
var<workgroup> wgQueue: u32;

fn lcRayPureNear(dir: vec3f, ray: LcViewRay) -> bool {
  if (lcRequireShortNear == 1u && (ray.s1.y > ray.s1.x || ray.s0.y >= 14000.0)) {
    return false;
  }
  let limitR = lcActiveMacroBounds().x - 1864.0;
  let shift = lcActiveFieldShift();
  let vel = vec2f(dot(dir, lc.localEast.xyz), dot(dir, lc.localNorth.xyz));
  if (ray.s0.y > ray.s0.x) {
    let a0 = abs(shift + vel * ray.s0.x);
    let b0 = abs(shift + vel * ray.s0.y);
    if (max(max(a0.x, a0.y), max(b0.x, b0.y)) >= limitR) {
      return false;
    }
  }
  if (ray.s1.y > ray.s1.x) {
    let a1 = abs(shift + vel * ray.s1.x);
    let b1 = abs(shift + vel * ray.s1.y);
    if (max(max(a1.x, a1.y), max(b1.x, b1.y)) >= limitR) {
      return false;
    }
  }
  return true;
}

fn lcClassifySurfaceDist(pxCenter: vec2f, rawDepth: f32, depthViewport: vec2f) -> f32 {
  let covered = rawDepth > 0.0;
  let surface = MZ_reconstructSceneDepth(
    pxCenter,
    rawDepth,
    vec4f(0.0, 0.0, depthViewport),
    lcScene.rasterInverseProjection,
    covered
  );
  if (!surface.valid) {
    return 1e30;
  }
  if (lcScene.jitterFlags.z > 0.5) {
    return max(0.0, -surface.positionEC.z);
  }
  return length(surface.positionEC);
}

fn lcClassifyRasterRayDirUv(uv: vec2f) -> vec3f {
  let nearH = lcScene.rasterInverseProjection * vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 1.0, 1.0);
  let nearP = nearH.xyz / nearH.w;
  let dirEC = select(normalize(nearP), vec3f(0.0, 0.0, -1.0), lcScene.jitterFlags.z > 0.5);
  return normalize((lcScene.inverseViewRotation * vec4f(dirEC, 0.0)).xyz);
}

// Track cloud-vs-sky silhouette presence (bits 16u/32u), near-vs-far cloud depth cliffs
// (bits 128u/256u), and active screen-space pan motion (bit 64u) across a 16x16 tile so High tier
// promotes ONLY actively moving cloud-gap / overlap silhouette perimeter tiles to 1x1 Queue 2
// (eliminating 2x2 Bayer checkerboard dots on backlit cloud gaps during pans at ~0.10 ms cost).
fn lcClassifyCloudEdgeMotion(px: vec2u, pPos: vec2f, dir: vec3f, sun: vec3f, inSizeI: vec2i, edgeMotionPx: f32) -> u32 {
  let prevD = textureLoad(prevDistTex, vec2i(px), 0).r;
  var rotPrevD = prevD;
  let rz = dot(dir, lc.prevForward.xyz);
  if (rz > 0.0) {
    let rndc = vec2f(dot(dir, lc.prevRight.xyz), dot(dir, lc.prevUp.xyz))
             / (rz * vec2f(lc.prevRight.w, lc.prevUp.w));
    let rpx = (vec2f(0.5) + vec2f(0.5, -0.5) * rndc) * lc.viewport.xy;
    if (all(rpx >= vec2f(0.0)) && all(rpx < lc.viewport.xy)) {
      let ri = clamp(vec2i(floor(rpx)), vec2i(0), inSizeI - vec2i(1));
      rotPrevD = textureLoad(prevDistTex, ri, 0).r;
    }
  }
  var bits = 0u;
  let camNearDeck = lc.camForward.w >= lc.cloudGeom.x - 160.0 && lc.camForward.w <= lc.cloudGeom.x + lc.cloudGeom.y + 160.0;
  let nearSubBaseCam = lc.camForward.w >= lc.cloudGeom.x - 160.0 && lc.camForward.w <= lc.cloudGeom.x + 25.0;
  let minEdgeDist = select(120.0, select(500.0, 2400.0, camNearDeck), lcTier >= 2u);
  if (prevD > minEdgeDist || rotPrevD > minEdgeDist) {
    bits |= 16u;
  }
  if (nearSubBaseCam && ((prevD > 380.0 && prevD < 3400.0) || (rotPrevD > 380.0 && rotPrevD < 3400.0))) {
    bits |= 512u;
  }
  if (prevD <= 0.0 || rotPrevD <= 0.0) {
    bits |= 32u;
  }
  if ((prevD > max(minEdgeDist, 1800.0) && prevD < 8200.0) || (rotPrevD > max(minEdgeDist, 1800.0) && rotPrevD < 8200.0)) {
    bits |= 128u;
  }
  if (prevD > 14000.0 || rotPrevD > 14000.0) {
    bits |= 256u;
  }
  let refD = select(rotPrevD, prevD, prevD > 0.0);
  if (refD > minEdgeDist) {
    let prev = dir * refD + lc.prevCloudMotion.xyz;
    let pz = dot(prev, lc.prevForward.xyz);
    if (pz <= 0.0) {
      bits |= 64u;
    } else {
      let ndc = vec2f(dot(prev, lc.prevRight.xyz), dot(prev, lc.prevUp.xyz))
              / (pz * vec2f(lc.prevRight.w, lc.prevUp.w));
      let prevPixel = (vec2f(0.5) + vec2f(0.5, -0.5) * ndc) * lc.viewport.xy;
      let motionPx = length(prevPixel - pPos);
      if (motionPx > edgeMotionPx) {
        bits |= 64u;
      }
    }
  }
  return bits;
}

@compute @workgroup_size(8, 8)
fn lcClassifyTilesMain(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  if (lid.x == 0u && lid.y == 0u) {
    atomicStore(&wgFlags, 0u);
  }
  workgroupBarrier();

  let inSizeU = vec2u(u32(lc.viewport.x + 0.5), u32(lc.viewport.y + 0.5));
  let inSizeI = vec2i(inSizeU);
  let tileOrigin = wgId.xy * 16u;
  let basePx = tileOrigin + lid.xy * 2u;
  let bayer = lcBayerOffset(u32(lc.localUp.w));
  let decoupled = lcScene.extra.w > 0.5;
  let softFadeM = max(1.0, lcScene.extra.x);
  let outSize = lcScene.fieldFarOrigin.zw;
  let outSizeI = vec2i(outSize);
  let depthScale = outSize * lc.viewport.zw;
  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0));
  let isCut = lc.prevForward.w > 0.5;
  let fastMotionPx = select(12.0, select(16.0, 28.0, lcTier == 3u), lcTier >= 2u);

  var localFlags = 0u;
  var completeMeta = array<vec2f, 4>(vec2f(1.0, 0.0), vec2f(1.0, 0.0), vec2f(1.0, 0.0), vec2f(1.0, 0.0));

  // Block-level Reverse-Z depth pre-scan (zero overlap at 1440p, zero mat4x4 work on pure sky):
  var blockAnySky = false;
  var blockMaxRd = 0.0;
  var blockMinSolidRd = 1.0;
  var blockValid = false;
  if (!decoupled) {
    for (var dy = 0u; dy < 2u; dy++) {
      for (var dx = 0u; dx < 2u; dx++) {
        let px = basePx + vec2u(dx, dy);
        if (px.x >= inSizeU.x || px.y >= inSizeU.y) {
          continue;
        }
        blockValid = true;
        let rd = textureLoad(sceneDepth, vec2i(px), 0);
        if (rd <= 0.0) {
          blockAnySky = true;
        } else {
          blockMaxRd = max(blockMaxRd, rd);
          blockMinSolidRd = min(blockMinSolidRd, rd);
        }
      }
    }
  } else if (basePx.x < inSizeU.x && basePx.y < inSizeU.y) {
    blockValid = true;
    let bx0 = clamp(i32(floor(f32(basePx.x) * depthScale.x)), 0, outSizeI.x - 1);
    let by0 = clamp(i32(floor(f32(basePx.y) * depthScale.y)), 0, outSizeI.y - 1);
    let bx1 = clamp(i32(ceil(f32(min(basePx.x + 2u, inSizeU.x)) * depthScale.x)), bx0 + 1, outSizeI.x);
    let by1 = clamp(i32(ceil(f32(min(basePx.y + 2u, inSizeU.y)) * depthScale.y)), by0 + 1, outSizeI.y);
    for (var oy = by0; oy < by1; oy++) {
      for (var ox = bx0; ox < bx1; ox++) {
        let rd = textureLoad(sceneDepth, vec2i(ox, oy), 0);
        if (rd <= 0.0) {
          blockAnySky = true;
        } else {
          blockMaxRd = max(blockMaxRd, rd);
          blockMinSolidRd = min(blockMinSolidRd, rd);
        }
      }
    }
  }

  if (blockValid && blockMaxRd <= 0.0) {
    // Fast path 1 (75-100% of screen): 100% pure sky across the 2x2 block -> zero depth reconstructions!
    let bPx = basePx + bayer;
    if (bPx.x < inSizeU.x && bPx.y < inSizeU.y) {
      let pPos = vec2f(bPx) + vec2f(0.5);
      let dir = lcPixelDir(pPos);
      let ray = lcViewRay(dir);
      let bayerHitsShell = ray.s0.y > ray.s0.x || ray.s1.y > ray.s1.x;
      var hitsShell = bayerHitsShell;
      if (!hitsShell) {
        let oppPx = basePx + (vec2u(1u) - bayer);
        if (oppPx.x < inSizeU.x && oppPx.y < inSizeU.y) {
          let oppRay = lcViewRay(lcPixelDir(vec2f(oppPx) + vec2f(0.5)));
          hitsShell = oppRay.s0.y > oppRay.s0.x || oppRay.s1.y > oppRay.s1.x;
        }
      }
      if (hitsShell) {
        localFlags |= 1u;
        if (bayerHitsShell && !lcRayPureNear(dir, ray)) {
          localFlags |= 1024u;
        }
        if (dot(dir, sun) > select(0.9995, 0.99985, lcTier >= 2u)) {
          localFlags |= 4u;
        }
        if (lcTier == 1u && ray.sky > 0.0 && ray.sky < 1.0) {
          localFlags |= 2u;
        }
        if (lcTier >= 1u && !isCut) {
          let prevMeta = textureLoad(prevCompleteTex, vec2i(bPx), 0);
          if (prevMeta.r < 0.5 && prevMeta.g > 0.001) {
            localFlags |= 8u;
          } else if (lcTier <= 2u) {
            localFlags |= lcClassifyCloudEdgeMotion(bPx, pPos, dir, sun, inSizeI, select(0.06, 1.6, lcTier == 2u));
          }
        }
      }
    }
  } else if (blockValid) {
    // Fast path 2: 100% solid block strictly in front of the cloud shell (ocean/ground Queue 0).
    var handledSolidOccluded = false;
    if (!blockAnySky) {
      let cPx = min(basePx + vec2u(1u), inSizeU - vec2u(1u));
      let cPosIn = vec2f(cPx);
      let cSkyRay = lcViewRay(lcPixelDir(cPosIn));
      let cMaxSkyM = max(cSkyRay.s0.y, cSkyRay.s1.y);
      let cMinEntryM = select(
        cSkyRay.s0.x,
        min(cSkyRay.s0.x, cSkyRay.s1.x),
        cSkyRay.s1.y > cSkyRay.s1.x && cSkyRay.s0.y > cSkyRay.s0.x
      );
      let depthVp = select(lc.viewport.xy, outSize, decoupled);
      let depthCenter = cPosIn * select(vec2f(1.0), depthScale, decoupled);
      let farSurfM = lcClassifySurfaceDist(depthCenter, blockMinSolidRd, depthVp);
      if (cMaxSkyM <= 0.0 || farSurfM * 1.03 <= cMinEntryM) {
        handledSolidOccluded = true;
        let cutEnc = select(0.0, lcEncodeCutDist(farSurfM), cMaxSkyM > 0.0 && farSurfM < cMaxSkyM + softFadeM * 2.0);
        let cf = select(1.0, 0.0, cMaxSkyM > 0.0 && farSurfM < cMaxSkyM + softFadeM * 2.0);
        for (var i = 0; i < 4; i++) {
          completeMeta[i] = vec2f(cf, cutEnc);
        }
        // Any elevated terrain (>= 16 m above WGS84 ellipsoid) whose unclipped lcViewRay enters the cloud
        // shell (`cMaxSkyM > 0`) MUST mark bit 2u so a mixed ridge-crest tile promotes to Queue 2
        // (`checkSceneDepth = true`) instead of running Queue 1 (`checkSceneDepth = false`) and punching
        // a 2x2 Bayer cloud lattice straight through the distant mountain (`30_sunny_alpine_valley`).
        // Interior 100%-solid terrain tiles have `flags & 1u == 0u` and still cull cleanly to Queue 0!
        let farHitAltM = select(0.0, lcHeightAt(lcPixelDir(cPosIn) * farSurfM), cMaxSkyM > 0.0);
        if (cMaxSkyM > 0.0) {
          localFlags |= 1024u;
        } else if (lcRequireShortNear == 1u) {
          // A neighbouring block may put this entire tile in Q1 even if its centre misses.
          let bPx = basePx + bayer;
          if (all(bPx < inSizeU)) {
            let bDir = lcPixelDir(vec2f(bPx) + vec2f(0.5));
            if (!lcRayPureNear(bDir, lcViewRay(bDir))) {
              localFlags |= 1024u;
            }
          }
        }
        if (cMaxSkyM > 0.0 && (farSurfM <= 3500.0 || farHitAltM >= 16.0)) {
          localFlags |= 2u;
        }
      }
    }

    if (!handledSolidOccluded) {
      var mixedSilhouetteNeedsQ2 = false;
      if (blockAnySky && blockMaxRd > 0.0) {
        if (lcTier == 1u) {
          mixedSilhouetteNeedsQ2 = true;
        } else {
          let cPx = min(basePx + vec2u(1u), inSizeU - vec2u(1u));
          let cPosIn = vec2f(cPx);
          let depthVp = select(lc.viewport.xy, outSize, decoupled);
          let depthCenter = cPosIn * select(vec2f(1.0), depthScale, decoupled);
          let nearSolidM = lcClassifySurfaceDist(depthCenter, blockMaxRd, depthVp);
          let nearSolidAltM = lcHeightAt(lcPixelDir(cPosIn) * nearSolidM);
          mixedSilhouetteNeedsQ2 = !(abs(nearSolidAltM) < 16.0 && nearSolidM > 12000.0);
        }
      }
      for (var dy = 0u; dy < 2u; dy++) {
        for (var dx = 0u; dx < 2u; dx++) {
          let idx = dy * 2u + dx;
          let px = basePx + vec2u(dx, dy);
          if (px.x >= inSizeU.x || px.y >= inSizeU.y) {
            continue;
          }
          let pPos = vec2f(px) + vec2f(0.5);
          let skyDir = lcPixelDir(pPos);
          let skyRay = lcViewRay(skyDir);
          let maxSkyM = max(skyRay.s0.y, skyRay.s1.y);
          let minSkyEntryM = select(
            skyRay.s0.x,
            min(skyRay.s0.x, skyRay.s1.x),
            skyRay.s1.y > skyRay.s1.x && skyRay.s0.y > skyRay.s0.x
          );

          var surfaceDistM = 1e30;
          var clippedByScene = false;
          var completeFlag = 1.0;
          var occludedInFront = false;
          var rasterUv = pPos * lc.viewport.zw;

          if (!decoupled) {
            let rawDepth = textureLoad(sceneDepth, vec2i(px), 0);
            if (rawDepth > 0.0) {
              surfaceDistM = lcClassifySurfaceDist(pPos, rawDepth, lc.viewport.xy);
              clippedByScene = (surfaceDistM < 1e29) && (maxSkyM > 0.0) && (surfaceDistM < maxSkyM + softFadeM * 2.0);
              completeFlag = select(1.0, 0.0, clippedByScene);
              if (clippedByScene && surfaceDistM <= minSkyEntryM) {
                occludedInFront = true;
              }
            }
          } else {
            let ox0 = clamp(i32(floor(f32(px.x) * depthScale.x)), 0, outSizeI.x - 1);
            let oy0 = clamp(i32(floor(f32(px.y) * depthScale.y)), 0, outSizeI.y - 1);
            let ox1 = clamp(i32(ceil(f32(px.x + 1u) * depthScale.x)), ox0 + 1, outSizeI.x);
            let oy1 = clamp(i32(ceil(f32(px.y + 1u) * depthScale.y)), oy0 + 1, outSizeI.y);
            var anySky = false;
            var minRd = 1.0;
            var minRdPos = vec2f(f32(ox0) + 0.5, f32(oy0) + 0.5);
            for (var oy = oy0; oy < oy1; oy++) {
              for (var ox = ox0; ox < ox1; ox++) {
                let rd = textureLoad(sceneDepth, vec2i(ox, oy), 0);
                if (rd <= 0.0) {
                  anySky = true;
                } else if (rd < minRd) {
                  minRd = rd;
                  minRdPos = vec2f(f32(ox) + 0.5, f32(oy) + 0.5);
                }
              }
            }
            if (!anySky && maxSkyM > 0.0) {
              let maxSurf = lcClassifySurfaceDist(minRdPos, minRd, outSize);
              if (maxSurf <= minSkyEntryM) {
                occludedInFront = true;
                completeFlag = 0.0;
                surfaceDistM = maxSurf;
                rasterUv = minRdPos / outSize;
                clippedByScene = true;
              } else if (maxSurf >= maxSkyM + softFadeM * 2.0) {
                clippedByScene = false;
                completeFlag = 1.0;
              } else {
                let cx = clamp((ox0 + ox1) / 2, 0, outSizeI.x - 1);
                let cy = clamp((oy0 + oy1) / 2, 0, outSizeI.y - 1);
                let cPos = vec2f(f32(cx) + 0.5, f32(cy) + 0.5);
                surfaceDistM = lcClassifySurfaceDist(cPos, textureLoad(sceneDepth, vec2i(cx, cy), 0), outSize);
                rasterUv = cPos / outSize;
                clippedByScene = surfaceDistM < maxSkyM + softFadeM * 2.0;
                completeFlag = select(1.0, 0.0, clippedByScene);
                if (clippedByScene && surfaceDistM <= minSkyEntryM) {
                  occludedInFront = true;
                }
              }
            }
          }

          let cutEnc = select(0.0, lcEncodeCutDist(surfaceDistM), clippedByScene);
          completeMeta[idx] = vec2f(completeFlag, cutEnc);

          var dir = skyDir;
          if (clippedByScene) {
            dir = lcClassifyRasterRayDirUv(rasterUv);
          }

          // Promote tiles containing real foreground/terrain silhouettes OR mixed sky+globe horizon edges
          // to 1x1 Queue 2 (preventing Queue 1 checkSceneDepth=false mismatch on curved horizon rows
          // and elevated >16 m mountains at any distance from punching 2x2 Bayer lattices through ridges).
          let hitAltM = select(0.0, lcHeightAt(dir * surfaceDistM), clippedByScene);
          let isSeaLevelEllipsoid = abs(hitAltM) < 16.0 && hitAltM < lc.cloudGeom.x - 24.0;
          let isEllipsoidHorizon =
            isSeaLevelEllipsoid &&
            ((clippedByScene && surfaceDistM > 12000.0) || (occludedInFront && surfaceDistM > 4000.0));
          if (isEllipsoidHorizon && !occludedInFront) {
            // Distant ellipsoid ocean/ground lies strictly below the cloud layer (lcViewRay already clips
            // to planet radius); keep completeFlag=1 so Queue 1 unsampled Bayer pixels stay UNSAMPLED
            // instead of being wiped to SAMPLED_EMPTY (which created 2x2 horizontal combing & cavity flicker).
            completeMeta[idx] = vec2f(1.0, 0.0);
          }
          if ((clippedByScene && !isEllipsoidHorizon) || mixedSilhouetteNeedsQ2) {
            localFlags |= 2u;
          }

          if (dx == bayer.x && dy == bayer.y && (skyRay.s0.y > skyRay.s0.x || skyRay.s1.y > skyRay.s1.x)) {
            if (!lcRayPureNear(skyDir, skyRay)) {
              localFlags |= 1024u;
            }
          }

          if (!occludedInFront) {
            var ray = skyRay;
            if (clippedByScene) {
              ray = lcViewRay(dir);
              ray.s0.y = min(ray.s0.y, surfaceDistM);
              ray.s1.y = min(ray.s1.y, surfaceDistM);
            }
            if (ray.s0.y > ray.s0.x || ray.s1.y > ray.s1.x) {
              localFlags |= 1u;
              if (dot(dir, sun) > select(0.9995, 0.99985, lcTier >= 2u)) {
                localFlags |= 4u;
              }
              if (lcTier == 1u && ray.sky > 0.0 && ray.sky < 1.0 && lc.camForward.w < lc.cloudGeom.x + lc.cloudGeom.y) {
                localFlags |= 2u;
              }
              if (lcTier >= 1u && !isCut && dx == bayer.x && dy == bayer.y) {
                let prevMeta = textureLoad(prevCompleteTex, vec2i(px), 0);
                if (!clippedByScene && prevMeta.r < 0.5 && prevMeta.g > 0.001) {
                  localFlags |= 8u;
                } else if (lcTier <= 2u) {
                  localFlags |= lcClassifyCloudEdgeMotion(px, pPos, dir, sun, inSizeI, select(0.06, 1.6, lcTier == 2u));
                }
              }
            }
          }
        }
      }
    }
  }

  atomicOr(&wgFlags, localFlags);
  workgroupBarrier();

  if (lid.x == 0u && lid.y == 0u) {
    let tilesX = (inSizeU.x + 15u) >> 4u;
    let tileIdx = wgId.y * tilesX + wgId.x;
    let flags = atomicLoad(&wgFlags);
    let prevHyst = lcTileState[tileIdx] & 3u;
    var q = 0u;
    var nextHyst = 0u;
    // Promote true cloud-vs-sky silhouette perimeter tiles (`hasCloudSkyEdge`) to 1x1 Queue 2 during
    // exterior camera motion/cuts (`33_sunset_gap_moving`, `05/08`), while keeping opaque cloud-over-cloud
    // interiors and diffused in-cloud flythrough vapor (`incloud_1450m_moving`) in Queue 1 (p95 <= 4.50 ms!).
    let camInsideDeckQ = lc.camForward.w >= lc.cloudGeom.x - 60.0 && lc.camForward.w <= lc.cloudGeom.x + lc.cloudGeom.y + 60.0;
    let camDeepInsideDeckQ = lc.camForward.w >= lc.cloudGeom.x + 30.0 && lc.camForward.w <= lc.cloudGeom.x + lc.cloudGeom.y + 60.0;
    let hasCloudSkyEdge = (flags & (16u | 32u)) == (16u | 32u);
    let closeOpening = lcTier == 1u && !camDeepInsideDeckQ && ((flags & (512u | 32u)) == (512u | 32u));
    let movingSilhouette = ((lcTier == 1u) || (lcTier == 2u && !camInsideDeckQ)) && ((flags & 64u) != 0u) && hasCloudSkyEdge;
    if ((flags & 1u) == 0u || lc.cloudWeather.x <= 0.005) {
      q = 0u;
      nextHyst = 0u;
    } else if ((flags & (2u | 4u | 8u)) != 0u || isCut || movingSilhouette || closeOpening) {
      // Promote only active disocclusions, terrain/horizon silhouettes, solar disc cone, cuts, and moving
      // cloud-sky edges (~8-12% of active tiles) to 1x1 Queue 2; steady & interior tiles run 2x2 Bayer Queue 1
      // landed strictly on native 2560x1440 pixel centers!
      q = 2u;
      let keepHyst = !isCut && ((flags & 2u) != 0u);
      nextHyst = select(0u, 1u, keepHyst);
    } else if (prevHyst > 0u) {
      q = 2u;
      nextHyst = prevHyst - 1u;
    } else {
      q = 1u;
      nextHyst = 0u;
    }
    lcTileState[tileIdx] = nextHyst;
    wgQueue = q;
    let packedTile = (wgId.x & 0xFFFFu) | (wgId.y << 16u);
    if (q == 1u) {
      let isPureNear = lcSplitNearQ1 != 0u && lcTier != 0u && ((flags & 1024u) == 0u);
      if (wgId.y < lcHalfTilesY) {
        if (isPureNear) {
          let slot = atomicAdd(&lcIndirect.q1aNearX, 1u);
          lcQueue1Tiles[lcHalfTileCap * 2u + slot] = packedTile;
        } else {
          let slot = atomicAdd(&lcIndirect.q1aX, 1u);
          lcQueue1Tiles[slot] = packedTile;
        }
      } else {
        if (isPureNear) {
          let slot = atomicAdd(&lcIndirect.q1bNearX, 1u);
          lcQueue1Tiles[lcHalfTileCap * 3u + slot] = packedTile;
        } else {
          let slot = atomicAdd(&lcIndirect.q1bX, 1u);
          lcQueue1Tiles[lcHalfTileCap + slot] = packedTile;
        }
      }
    } else if (q == 2u) {
      let slot = atomicAdd(&lcIndirect.q2X, 4u);
      lcQueue2Tiles[slot >> 2u] = packedTile;
    }
    /* CLOUD_CLASSIFY_DIAG_QUEUE */
  }
  workgroupBarrier();

  let q = wgQueue;
  if (q == 0u) {
    // Queue 0: only write compact rgba8unorm state (cloudTemporalResolve skips color/dist reads for SampledEmpty).
    var written = 0u;
    for (var dy = 0u; dy < 2u; dy++) {
      for (var dx = 0u; dx < 2u; dx++) {
        let px = basePx + vec2u(dx, dy);
        if (px.x >= inSizeU.x || px.y >= inSizeU.y) {
          continue;
        }
        let m = completeMeta[dy * 2u + dx];
        textureStore(lcCompleteOut, vec2i(px), vec4f(m.x, m.y, LC_STATE_SAMPLED_EMPTY, 0.0));
        written += 1u;
      }
    }
    /* CLOUD_CLASSIFY_DIAG_PIXELS */
  } else if (q == 1u) {
    // Queue 1: only write compact rgba8unorm state for the 3 unsampled Bayer pixels (~16 MB/frame VRAM saved).
    var written = 0u;
    for (var dy = 0u; dy < 2u; dy++) {
      for (var dx = 0u; dx < 2u; dx++) {
        if (dx == bayer.x && dy == bayer.y) {
          continue;
        }
        let px = basePx + vec2u(dx, dy);
        if (px.x >= inSizeU.x || px.y >= inSizeU.y) {
          continue;
        }
        let m = completeMeta[dy * 2u + dx];
        let st = select(LC_STATE_SAMPLED_EMPTY, LC_STATE_UNSAMPLED, m.x > 0.5);
        textureStore(lcCompleteOut, vec2i(px), vec4f(m.x, m.y, st, 0.5));
        written += 1u;
      }
    }
    /* CLOUD_CLASSIFY_DIAG_PIXELS */
  }
}
