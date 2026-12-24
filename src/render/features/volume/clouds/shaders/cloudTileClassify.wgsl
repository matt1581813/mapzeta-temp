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
  q1X: atomic<u32>,
  q1Y: u32,
  q1Z: u32,
  q2X: atomic<u32>,
  q2Y: u32,
  q2Z: u32,
};

@group(3) @binding(0) var<storage, read_write> lcIndirect: LcIndirectArgs;
@group(3) @binding(1) var<storage, read_write> lcQueue1Tiles: array<u32>;
@group(3) @binding(2) var<storage, read_write> lcQueue2Tiles: array<u32>;
@group(3) @binding(3) var<storage, read_write> lcTileState: array<u32>;
/* CLOUD_CLASSIFY_DIAG_BINDING */

override lcTier: u32 = 1u;

var<workgroup> wgFlags: atomic<u32>;
var<workgroup> wgQueue: u32;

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

// Track high-contrast distant cloud-vs-sky silhouette presence (bits 16u/32u) and fast sweep
// motion (bit 64u) across a 16x16 tile so High tier promotes ONLY fast-sweeping distant puff
// silhouettes (refD > 8 km, motionPx > 5.0) to 1x1 Queue 2 without inflating normal-panning scenes.
fn lcClassifyCloudEdgeMotion(px: vec2u, pPos: vec2f, dir: vec3f, inSizeI: vec2i, edgeMotionPx: f32) -> u32 {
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
  if (prevD > 8000.0 || rotPrevD > 8000.0) {
    bits |= 16u;
  }
  if (prevD <= 0.0 || rotPrevD <= 0.0) {
    bits |= 32u;
  }
  let refD = select(rotPrevD, prevD, prevD > 0.0);
  if (refD > 8000.0) {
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
      var hitsShell = ray.s0.y > ray.s0.x || ray.s1.y > ray.s1.x;
      if (!hitsShell) {
        let oppPx = basePx + (vec2u(1u) - bayer);
        if (oppPx.x < inSizeU.x && oppPx.y < inSizeU.y) {
          let oppRay = lcViewRay(lcPixelDir(vec2f(oppPx) + vec2f(0.5)));
          hitsShell = oppRay.s0.y > oppRay.s0.x || oppRay.s1.y > oppRay.s1.x;
        }
      }
      if (hitsShell) {
        localFlags |= 1u;
        if (dot(dir, sun) > select(0.9995, 0.99985, lcTier >= 2u)) {
          localFlags |= 4u;
        }
        if (lcTier == 1u && ray.sky > 0.0 && ray.sky < 1.0) {
          localFlags |= 2u;
        }
        if (!isCut) {
          let prevMeta = textureLoad(prevCompleteTex, vec2i(bPx), 0);
          if (prevMeta.r < 0.5) {
            localFlags |= 8u;
          } else if (lcTier == 1u) {
            let prevD = textureLoad(prevDistTex, vec2i(bPx), 0).r;
            if (prevD > 0.0) {
              let prev = dir * prevD + lc.prevCloudMotion.xyz;
              let pz = dot(prev, lc.prevForward.xyz);
              if (pz <= 0.0) {
                localFlags |= 8u;
              } else {
                let ndc = vec2f(dot(prev, lc.prevRight.xyz), dot(prev, lc.prevUp.xyz))
                        / (pz * vec2f(lc.prevRight.w, lc.prevUp.w));
                let prevPixel = (vec2f(0.5) + vec2f(0.5, -0.5) * ndc) * lc.viewport.xy;
                let motionPx = length(prevPixel - pPos);
                if (
                  motionPx > fastMotionPx ||
                  (motionPx > 0.25 && (any(prevPixel < vec2f(0.0)) || any(prevPixel >= lc.viewport.xy)))
                ) {
                  localFlags |= 8u;
                }
              }
            }
          } else if (lcTier == 2u) {
            localFlags |= lcClassifyCloudEdgeMotion(bPx, pPos, dir, inSizeI, 5.0);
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
        if (cMaxSkyM > 0.0 && farSurfM <= 3500.0) {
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
          mixedSilhouetteNeedsQ2 = !(nearSolidAltM < lc.cloudGeom.x - 24.0 && nearSolidM > 12000.0);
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
          // and elevated >12 km terrain piercing the cloud layer).
          let hitAltM = select(0.0, lcHeightAt(dir * surfaceDistM), clippedByScene);
          let belowCloudBase = hitAltM < lc.cloudGeom.x - 24.0;
          let isEllipsoidHorizon =
            belowCloudBase &&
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
              if (lcTier == 1u && ray.sky > 0.0 && ray.sky < 1.0) {
                localFlags |= 2u;
              }
              if (!isCut && dx == bayer.x && dy == bayer.y) {
                let prevMeta = textureLoad(prevCompleteTex, vec2i(px), 0);
                if (!clippedByScene && prevMeta.r < 0.5) {
                  localFlags |= 8u;
                } else if (lcTier == 1u) {
                  let prevD = textureLoad(prevDistTex, vec2i(px), 0).r;
                  if (prevD > 0.0) {
                    let prev = dir * prevD + lc.prevCloudMotion.xyz;
                    let pz = dot(prev, lc.prevForward.xyz);
                    if (pz <= 0.0) {
                      localFlags |= 8u;
                    } else {
                      let ndc = vec2f(dot(prev, lc.prevRight.xyz), dot(prev, lc.prevUp.xyz))
                              / (pz * vec2f(lc.prevRight.w, lc.prevUp.w));
                      let prevPixel = (vec2f(0.5) + vec2f(0.5, -0.5) * ndc) * lc.viewport.xy;
                      let motionPx = length(prevPixel - pPos);
                      if (
                        motionPx > fastMotionPx ||
                        (motionPx > 0.25 && (any(prevPixel < vec2f(0.0)) || any(prevPixel >= lc.viewport.xy)))
                      ) {
                        localFlags |= 8u;
                      }
                    }
                  }
                } else if (lcTier == 2u) {
                  localFlags |= lcClassifyCloudEdgeMotion(px, pPos, dir, inSizeI, 5.0);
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
    // On High/Med/Low, camera cuts run pure-sky tiles in Queue 1 (2x2 Bayer with bilinear resolve
    // fallback) instead of promoting 100% of screen tiles to Queue 2, eliminating 3.6ms cut spikes.
    let cutToQ2 = isCut && lcTier == 1u;
    let movingSilhouette = (lcTier == 2u) && ((flags & (16u | 32u | 64u)) == (16u | 32u | 64u));
    if ((flags & 1u) == 0u || lc.cloudWeather.x <= 0.005) {
      q = 0u;
      nextHyst = 0u;
    } else if (cutToQ2 || (flags & (2u | 4u | 8u)) != 0u || movingSilhouette) {
      q = 2u;
      // Hold 1-frame hysteresis for silhouettes/Ultra motion; skip extra hysteresis on High+ pure edge motion.
      let keepHyst = !isCut && (lcTier == 1u || (flags & 2u) != 0u);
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
      let slot = atomicAdd(&lcIndirect.q1X, 1u);
      lcQueue1Tiles[slot] = packedTile;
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
