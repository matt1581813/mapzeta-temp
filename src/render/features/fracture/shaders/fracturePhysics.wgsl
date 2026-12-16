// Full-featured single-dispatch GPU rigid-body destruction physics shader:
// - Unified shared ENU meter coordinate space across all building sections & models
// - Dynamic gravity + true-dimension quadratic aerodynamic drag per shard (A_eff / mass)
// - Live GPU physics fields (radialBlast, vortex with roof ceiling cap, wind, gravityWell)
// - Ground-plane + static building core AABB proxy collisions with restitution, friction & tumble damping
// - Double-buffered spatial hash grid (2x2x2 half-cell neighborhood) shard-to-shard elastic collisions
//   with newborn same-fracture sibling grace suppression
// - Atomic 528B sleep + high-energy impact readback queue feeding automatic secondary fracturing
// - Exact dual-slot 3x4 affine matrices for artifact-free HDR / OIT Glass / TAA motion vectors

struct FractureSimParams {
  // x: stepDt, y: gravity, z: linearDampingScale, w: angularDampingScale
  stepCfg: vec4f,
  // x: pieceCount, y: maxPieces, z: srcSlot (0 or 1), w: dstSlot (0 or 1)
  layoutInfo: vec4u,
  // x: matCurrSlot (0 or 1), y: matPrevSlot (0 or 1), z: simTick,
  // w: flags (bit0=repairOnly, bit1=firstFramePrevSame, bit2=hasPrevGrid, bits8..15=subSteps)
  frameInfo: vec4u,
  // x: sleepLinearSpeed, y: sleepAngularSpeed, z: sleepDelaySeconds, w: bitcast<f32>(wakeRevision)
  sleepCfg: vec4f,
  // x: simTimeSec, y: impactMinImpulse, z: impactMinClosingSpeed, w: gridCellSize
  worldCfg: vec4f,
  // x: fieldCount (<=16), y: staticBoxCount (<=32), z: gridBucketCount (4096), w: maxImpacts (16)
  countsCfg: vec4u,
}

struct FracturePieceInit {
  // xyz: initial ENU centroid, w: mass
  centroidMass: vec4f,
  // xyz: half extents in ENU meters, w: collision radius
  extentsRad: vec4f,
  // xyz: ENU up direction (unit), w: ground plane offset dot(groundPt, up)
  upGround: vec4f,
  // x: restitution, y: friction, z: gravityScale, w: bitcast<f32>(aliveFlags: bit0=alive, bit1=glass)
  materialCfg: vec4f,
  // x: quadratic aeroDragK (1/m), y: linearDamping, z: angularDamping, w: bornSimSec
  aeroCfg: vec4f,
  // x: fractureId, y: materialCode, z: pad, w: pad
  ownerInfo: vec4u,
}

struct GpuPhysicsField {
  // x: kind (1=radialBlast, 2=vortex, 3=wind, 4=gravityWell), y: falloff (0=none,1=lin,2=quad,3=smooth),
  // z: oneShot (0 or 1), w: angularStrength
  kindCfg: vec4f,
  // xyz: center in ENU sim space, w: radius
  centerRadius: vec4f,
  // xyz: unit axis, w: height
  axisHeight: vec4f,
  // x: strength, y: upwardLift, z: inwardPull, w: turbulence
  strengthCfg: vec4f,
}

struct GpuStaticBox {
  // xyz: min corner in ENU sim space, w: restitution
  minRest: vec4f,
  // xyz: max corner in ENU sim space, w: friction
  maxFric: vec4f,
}

struct FractureEnvData {
  fields: array<GpuPhysicsField, 16>,
  staticBoxes: array<GpuStaticBox, 32>,
}

struct GpuImpactRecord {
  // x: slotA, y: slotB (0xffffffff = static), z: bitcast<u32>(impulse), w: bitcast<u32>(closingSpeed)
  slotInfo: vec4u,
  // xyz: impact point in ENU sim space, w: bitcast<f32>(flags: bit0=bIsStatic, bit1=hasValidPoint)
  pointFlags: vec4f,
}

struct FractureStateBuffer {
  activeCount: atomic<u32>,
  wakeRevision: u32,
  simTick: u32,
  impactCount: atomic<u32>,
  impacts: array<GpuImpactRecord, 16>,
  // Dual ping-pong slots: slot s starts at s * maxPieces * 4 vec4f words.
  // Per piece (4 vec4f):
  //   [0]: pos.xyz (in shared ENU frame), sleepTimer
  //   [1]: vel.xyz, physState (0=dead, 1=awake, 2=sleeping)
  //   [2]: quat.xyzw (unit orientation quaternion)
  //   [3]: angVel.xyz, pad
  slots: array<vec4f>,
}

// Double-buffered spatial hash grid:
// counts[slot * 4096 + bucket] stores atomic occupancy count (clamped to 8 entries per bucket),
// entries[slot * 4096 * 8 + bucket * 8 + k] stores piece indices.
const GRID_BUCKETS: u32 = 4096u;
const GRID_BUCKET_CAP: u32 = 8u;
const STATIC_SLOT_ID: u32 = 0xffffffffu;

struct FractureSpatialGrid {
  counts: array<atomic<u32>, 8192>,
  entries: array<u32, 65536>,
}

@group(0) @binding(0) var<uniform> simParams: FractureSimParams;
@group(0) @binding(1) var<storage, read> pieceInit: array<FracturePieceInit>;
@group(0) @binding(2) var<storage, read> envData: FractureEnvData;
@group(0) @binding(3) var<storage, read_write> stateBuf: FractureStateBuffer;
@group(0) @binding(4) var<storage, read_write> pieceMats: array<vec4f>;
@group(0) @binding(5) var<storage, read_write> gridBuf: FractureSpatialGrid;

var<workgroup> wgAwakeCount: atomic<u32>;

fn quatMul(a: vec4f, b: vec4f) -> vec4f {
  return vec4f(
    a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z
  );
}

fn writeRigidMatrix(matSlot: u32, pieceIdx: u32, q: vec4f, pos: vec3f) {
  let maxPieces = simParams.layoutInfo.y;
  let base = (matSlot * maxPieces + pieceIdx) * 3u;
  let xx = q.x * q.x;
  let yy = q.y * q.y;
  let zz = q.z * q.z;
  let xy = q.x * q.y;
  let xz = q.x * q.z;
  let yz = q.y * q.z;
  let wx = q.w * q.x;
  let wy = q.w * q.y;
  let wz = q.w * q.z;

  pieceMats[base] = vec4f(1.0 - 2.0 * (yy + zz), 2.0 * (xy - wz), 2.0 * (xz + wy), pos.x);
  pieceMats[base + 1u] = vec4f(2.0 * (xy + wz), 1.0 - 2.0 * (xx + zz), 2.0 * (yz - wx), pos.y);
  pieceMats[base + 2u] = vec4f(2.0 * (xz - wy), 2.0 * (yz + wx), 1.0 - 2.0 * (xx + yy), pos.z);
}

fn copyRigidMatrix(srcSlot: u32, dstSlot: u32, pieceIdx: u32) {
  let maxPieces = simParams.layoutInfo.y;
  let sBase = (srcSlot * maxPieces + pieceIdx) * 3u;
  let dBase = (dstSlot * maxPieces + pieceIdx) * 3u;
  pieceMats[dBase] = pieceMats[sBase];
  pieceMats[dBase + 1u] = pieceMats[sBase + 1u];
  pieceMats[dBase + 2u] = pieceMats[sBase + 2u];
}

fn hashCell(cx: i32, cy: i32, cz: i32) -> u32 {
  let h = (bitcast<u32>(cx) * 73856093u) ^ (bitcast<u32>(cy) * 19349663u) ^ (bitcast<u32>(cz) * 83492791u);
  return h & (GRID_BUCKETS - 1u);
}

fn evalFalloff(u: f32, kind: f32) -> f32 {
  if (u >= 1.0) {
    return 0.0;
  }
  if (u <= 0.0) {
    return 1.0;
  }
  let k = 1.0 - u;
  if (kind < 0.5) {
    return 1.0;
  }
  if (kind < 1.5) {
    return k;
  }
  if (kind < 2.5) {
    return k * k;
  }
  return k * k * (3.0 - 2.0 * k);
}

fn recordGpuImpact(slotA: u32, slotB: u32, impulse: f32, closingSpeed: f32, pt: vec3f, isStatic: bool) {
  let maxImp = simParams.countsCfg.w;
  if (maxImp == 0u || impulse < simParams.worldCfg.y || closingSpeed < simParams.worldCfg.z) {
    return;
  }
  let idx = atomicAdd(&stateBuf.impactCount, 1u);
  if (idx < maxImp) {
    let flags = select(2u, 3u, isStatic);
    stateBuf.impacts[idx].slotInfo = vec4u(slotA, slotB, bitcast<u32>(impulse), bitcast<u32>(closingSpeed));
    stateBuf.impacts[idx].pointFlags = vec4f(pt, bitcast<f32>(flags));
  }
}

fn effectiveShardRadius(info: FracturePieceInit) -> f32 {
  let ext = info.extentsRad.xyz;
  let minH = min(ext.x, min(ext.y, ext.z));
  let maxH = max(ext.x, max(ext.y, ext.z));
  let isGlass = (bitcast<u32>(info.materialCfg.w) & 2u) != 0u;
  return select(
    clamp(mix(minH, info.extentsRad.w, 0.35), 0.05, 1.1),
    clamp(minH * 1.5 + maxH * 0.12, 0.04, 0.36),
    isGlass
  );
}

@compute @workgroup_size(64)
fn stepFracturePhysics(
  @builtin(global_invocation_id) gid: vec3u,
  @builtin(local_invocation_index) lid: u32
) {
  if (lid == 0u) {
    atomicStore(&wgAwakeCount, 0u);
  }
  workgroupBarrier();

  let pieceIdx = gid.x;
  let pieceCount = simParams.layoutInfo.x;
  let maxPieces = simParams.layoutInfo.y;
  let srcSlot = simParams.layoutInfo.z;
  let dstSlot = simParams.layoutInfo.w;
  let currMatSlot = simParams.frameInfo.x;
  let prevMatSlot = simParams.frameInfo.y;
  let repairOnly = (simParams.frameInfo.w & 1u) != 0u;
  let forcePrevSame = (simParams.frameInfo.w & 2u) != 0u;
  let hasPrevGrid = (simParams.frameInfo.w & 4u) != 0u;
  let subSteps = max(1u, (simParams.frameInfo.w >> 8u) & 0xffu);
  let fieldCount = min(simParams.countsCfg.x, 16u);
  let staticBoxCount = min(simParams.countsCfg.y, 32u);
  let cellSize = max(0.5, simParams.worldCfg.w);
  let invCell = 1.0 / cellSize;

  var isAwake = 0u;

  if (pieceIdx < pieceCount) {
    let srcBase = (srcSlot * maxPieces + pieceIdx) * 4u;
    let dstBase = (dstSlot * maxPieces + pieceIdx) * 4u;

    let s0 = stateBuf.slots[srcBase];
    let s1 = stateBuf.slots[srcBase + 1u];
    let s2 = stateBuf.slots[srcBase + 2u];
    let s3 = stateBuf.slots[srcBase + 3u];

    var pos = s0.xyz;
    var sleepTimer = s0.w;
    var vel = s1.xyz;
    var physState = s1.w;
    var quat = s2;
    var angVel = s3.xyz;

    let pieceInfo = pieceInit[pieceIdx];
    let aliveBits = bitcast<u32>(pieceInfo.materialCfg.w);
    let alive = (aliveBits & 1u) != 0u;

    // Live physics fields wake sleeping ground shards immediately (e.g. ground blast or tornado).
    if (alive && !repairOnly && physState >= 1.5 && fieldCount > 0u) {
      physState = 1.0;
      sleepTimer = 0.0;
    }

    if (!alive || physState < 0.5) {
      physState = 0.0;
      if (srcSlot != dstSlot) {
        stateBuf.slots[dstBase] = vec4f(pos, sleepTimer);
        stateBuf.slots[dstBase + 1u] = vec4f(0.0, 0.0, 0.0, 0.0);
        stateBuf.slots[dstBase + 2u] = quat;
        stateBuf.slots[dstBase + 3u] = vec4f(0.0, 0.0, 0.0, 0.0);
      }
    } else if (repairOnly || physState >= 1.5) {
      if (srcSlot != dstSlot) {
        stateBuf.slots[dstBase] = s0;
        stateBuf.slots[dstBase + 1u] = s1;
        stateBuf.slots[dstBase + 2u] = s2;
        stateBuf.slots[dstBase + 3u] = s3;
      }
      writeRigidMatrix(currMatSlot, pieceIdx, quat, pos);
      if (forcePrevSame || physState >= 1.5) {
        writeRigidMatrix(prevMatSlot, pieceIdx, quat, pos);
      }
    } else {
      let dt = simParams.stepCfg.x;
      let grav = simParams.stepCfg.y * pieceInfo.materialCfg.z;
      let mass = max(0.05, pieceInfo.centroidMass.w);
      let invMass = 1.0 / mass;
      let upDir = pieceInfo.upGround.xyz;
      let groundLevel = pieceInfo.upGround.w;
      let isGlass = (aliveBits & 2u) != 0u;
      let minHalf = min(pieceInfo.extentsRad.x, min(pieceInfo.extentsRad.y, pieceInfo.extentsRad.z));
      let collHalf = select(
        mix(minHalf, pieceInfo.extentsRad.w, 0.35),
        max(0.02, minHalf * 1.15),
        isGlass
      );
      let shardRad = effectiveShardRadius(pieceInfo);
      let restitution = pieceInfo.materialCfg.x;
      let friction = pieceInfo.materialCfg.y;
      let aeroDragK = pieceInfo.aeroCfg.x;
      let linDampBase = max(0.0, 1.0 - pieceInfo.aeroCfg.y * simParams.stepCfg.z * dt);
      let angDampBase = max(0.0, 1.0 - pieceInfo.aeroCfg.z * simParams.stepCfg.w * dt);
      let myFractureId = pieceInfo.ownerInfo.x;
      let myAge = max(0.0, simParams.worldCfg.x - pieceInfo.aeroCfg.w);

      // 1. Shard-to-shard elastic collision via previous-frame 2x2x2 spatial hash grid (zero data race).
      var bestDynImp = 0.0;
      var bestDynSpeed = 0.0;
      var bestDynOther = 0u;
      var bestDynPt = pos;
      if (hasPrevGrid && pieceCount > 1u) {
        let baseCoord = vec3i(floor(pos * invCell - vec3f(0.5)));
        let srcGridCountBase = srcSlot * GRID_BUCKETS;
        let srcGridEntryBase = srcSlot * GRID_BUCKETS * GRID_BUCKET_CAP;
        var posCorr = vec3f(0.0);
        var velDelta = vec3f(0.0);
        var angDelta = vec3f(0.0);
        var hitCount = 0u;

        for (var oz: i32 = 0; oz < 2; oz = oz + 1) {
          for (var oy: i32 = 0; oy < 2; oy = oy + 1) {
            for (var ox: i32 = 0; ox < 2; ox = ox + 1) {
              let bucket = hashCell(baseCoord.x + ox, baseCoord.y + oy, baseCoord.z + oz);
              let occ = min(atomicLoad(&gridBuf.counts[srcGridCountBase + bucket]), GRID_BUCKET_CAP);
              let entryOff = srcGridEntryBase + bucket * GRID_BUCKET_CAP;
              for (var k: u32 = 0u; k < occ; k = k + 1u) {
                let otherIdx = gridBuf.entries[entryOff + k];
                if (otherIdx == pieceIdx || otherIdx >= pieceCount) {
                  continue;
                }
                let oInfo = pieceInit[otherIdx];
                if ((bitcast<u32>(oInfo.materialCfg.w) & 1u) == 0u) {
                  continue;
                }
                // Newborn sibling shards from the same fracture event must not self-brake on takeoff.
                if (oInfo.ownerInfo.x == myFractureId && myAge < 0.55) {
                  continue;
                }
                let oSrc = (srcSlot * maxPieces + otherIdx) * 4u;
                let oPos = stateBuf.slots[oSrc].xyz;
                let oVelState = stateBuf.slots[oSrc + 1u];
                if (oVelState.w < 0.5) {
                  continue;
                }
                let diff = pos - oPos;
                let distSq = dot(diff, diff);
                let minDist = (shardRad + effectiveShardRadius(oInfo)) * 0.72;
                if (distSq >= minDist * minDist || distSq < 1e-8) {
                  continue;
                }
                let dist = sqrt(distSq);
                let n = diff / dist;
                let pen = minDist - dist;
                let oMass = max(0.05, oInfo.centroidMass.w);
                let oInvMass = select(1.0 / oMass, 0.0, oVelState.w >= 1.5);
                let invSum = invMass + oInvMass;
                if (invSum <= 1e-6) {
                  continue;
                }
                let share = invMass / invSum;
                posCorr = posCorr + n * (pen * share * 0.25);

                let relVel = vel - oVelState.xyz;
                let vn = dot(relVel, n);
                if (vn < 0.0) {
                  let e = min(restitution, oInfo.materialCfg.x) * 0.7;
                  let j = -(1.0 + e) * vn / invSum;
                  velDelta = velDelta + n * (j * invMass * 0.65);
                  // Tangential collision friction induces gentle realistic tumbling without high-frequency jitter.
                  let vTan = relVel - n * vn;
                  let vTanLen = length(vTan);
                  if (vTanLen > 1e-3) {
                    let mu = min(friction, oInfo.materialCfg.y) * 0.25;
                    let jt = min(vTanLen / invSum, j * mu);
                    let tanDir = vTan / vTanLen;
                    velDelta = velDelta - tanDir * (jt * invMass * 0.5);
                    angDelta = angDelta + cross(n, tanDir) * (jt * invMass * 0.25);
                  }
                  if (oInfo.ownerInfo.x != myFractureId && j > bestDynImp) {
                    bestDynImp = j;
                    bestDynSpeed = -vn;
                    bestDynOther = otherIdx;
                    bestDynPt = oPos + n * (dist * 0.5);
                  }
                }
                hitCount = hitCount + 1u;
                if (hitCount >= 4u) {
                  break;
                }
              }
              if (hitCount >= 4u) {
                break;
              }
            }
            if (hitCount >= 4u) {
              break;
            }
          }
          if (hitCount >= 4u) {
            break;
          }
        }

        if (hitCount > 0u) {
          pos = pos + clamp(posCorr, vec3f(-0.08), vec3f(0.08));
          vel = vel + clamp(velDelta, vec3f(-8.0), vec3f(8.0));
          angVel = angVel + clamp(angDelta, vec3f(-4.5), vec3f(4.5));
        }
        if (bestDynImp > 0.0 && pieceIdx < bestDynOther) {
          recordGpuImpact(pieceIdx, bestDynOther, bestDynImp, bestDynSpeed, bestDynPt, false);
        }
      }

      // 2. Apply one-shot impulse fields (e.g. radialBlast) once at start of frame.
      let simTime = simParams.worldCfg.x;
      for (var fi: u32 = 0u; fi < fieldCount; fi = fi + 1u) {
        let f = envData.fields[fi];
        if (f.kindCfg.z < 0.5) {
          continue;
        }
        let kind = f.kindCfg.x;
        let rel = pos - f.centerRadius.xyz;
        if (kind > 0.5 && kind < 1.5) {
          // radialBlast oneShot
          let rMax = max(0.25, f.centerRadius.w);
          let dist = length(rel);
          if (dist < rMax) {
            let w = evalFalloff(dist / rMax, f.kindCfg.y);
            if (w > 1e-5) {
              let dir = select(
                normalize(vec3f(cos(f32(pieceIdx) * 2.39996), sin(f32(pieceIdx) * 2.39996), 0.5)),
                rel / dist,
                dist > 1e-4
              );
              let radDv = min(26.0, f.strengthCfg.x * w);
              let liftDv = select(
                min(6.0, abs(radDv) * 0.25),
                min(12.0, f.strengthCfg.y * w),
                abs(f.strengthCfg.y) > 1e-4
              );
              vel = vel + dir * radDv + upDir * liftDv;
              let angMag = abs(radDv) * f.kindCfg.w * 0.25;
              let ph = f32(pieceIdx) * 1.73205;
              angVel = angVel + vec3f(sin(ph), cos(ph * 1.3), sin(ph * 0.7 + 1.1)) * angMag;
            }
          }
        }
      }

      // 3. Multi-substep rigid-body integration with continuous physics fields, quadratic air drag,
      //    ground plane, and static building core AABB proxy collisions.
      var bestStaticImp = 0.0;
      var bestStaticSpeed = 0.0;
      var bestStaticPt = pos;

      for (var stepIdx = 0u; stepIdx < subSteps; stepIdx = stepIdx + 1u) {
        let curTime = simTime + f32(stepIdx) * dt;
        var fieldAcc = vec3f(0.0);
        var fieldAngAcc = vec3f(0.0);

        for (var fi: u32 = 0u; fi < fieldCount; fi = fi + 1u) {
          let f = envData.fields[fi];
          if (f.kindCfg.z >= 0.5) {
            continue;
          }
          let kind = f.kindCfg.x;
          let rel = pos - f.centerRadius.xyz;
          let rMax = max(0.25, f.centerRadius.w);

          if (kind > 1.5 && kind < 2.5) {
            // Rankine physical vortex matching CPU evaluateField.ts 1:1:
            // broad horizontal suction envelope, hollow core eye anti-collapse push, upper roof
            // ceiling taper (72%-90%), and natural terminal speed equilibrium via quadratic air drag.
            let ax = f.axisHeight.xyz;
            let h = dot(rel, ax);
            let maxH = max(1.0, f.axisHeight.w);
            if (h >= -15.0 && h <= maxH) {
              let radVec = rel - ax * h;
              let r = length(radVec);
              if (r < rMax) {
                let hRatio = max(0.0, h / maxH);
                let hEnv = sqrt(evalFalloff(r / rMax, f.kindCfg.y));
                let swirlH = select(1.0, max(0.15, (1.0 - hRatio) / 0.12), hRatio > 0.88);
                let rw = hEnv * swirlH;
                if (rw > 1e-5) {
                  let coreR = max(1.0, rMax * 0.18);
                  let coreScale = select(1.0, max(0.35, r / coreR), r < coreR);
                  let radDir = select(
                    vec3f(cos(f32(pieceIdx) * 2.39996 + curTime), sin(f32(pieceIdx) * 2.39996 + curTime), 0.0),
                    radVec / r,
                    r > 1e-4
                  );
                  let tanDir = cross(ax, radDir);
                  let swirlAcc = f.strengthCfg.x * rw * coreScale;
                  let pullFactor = select(-0.35, 1.0, r > coreR * 0.65);
                  let inwardAcc = f.strengthCfg.z * rw * pullFactor;
                  let liftCeil = select(
                    select(-0.35, (0.9 - hRatio) / 0.18, hRatio < 0.9),
                    1.0,
                    hRatio <= 0.72
                  );
                  let liftAcc = f.strengthCfg.y * hEnv * liftCeil;
                  var turb = vec3f(0.0);
                  if (f.strengthCfg.w > 0.0) {
                    let tp = curTime * 2.4 + f32(pieceIdx) * 0.61803;
                    turb = vec3f(
                      sin(pos.y * 0.13 + tp),
                      cos(pos.z * 0.11 - tp * 1.1),
                      sin(pos.x * 0.15 + tp * 0.8) * 0.6
                    ) * (f.strengthCfg.w * rw);
                  }
                  fieldAcc = fieldAcc + tanDir * swirlAcc - radDir * inwardAcc + ax * liftAcc + turb;
                  let ap = curTime * 3.1 + f32(pieceIdx) * 1.41421;
                  fieldAngAcc =
                    fieldAngAcc +
                    vec3f(cos(ap), sin(ap * 1.2), ax.z * 0.6 + sin(ap * 0.7) * 0.4) *
                      (abs(swirlAcc) * f.kindCfg.w * 0.08);
                }
              }
            }
          } else if (kind > 2.5 && kind < 3.5) {
            // directional wind
            let dist = length(rel);
            if (dist < rMax) {
              let w = evalFalloff(dist / rMax, f.kindCfg.y);
              if (w > 1e-5) {
                let ax = f.axisHeight.xyz;
                let gust = 1.0 + 0.25 * sin(curTime * 2.1 + dot(pos, ax) * 0.06);
                var turb = vec3f(0.0);
                if (f.strengthCfg.w > 0.0) {
                  let tp = curTime * 2.7 + f32(pieceIdx) * 0.91;
                  turb = vec3f(sin(tp), cos(tp * 1.17), sin(tp * 0.73) * 0.5) * (f.strengthCfg.w * w);
                }
                fieldAcc = fieldAcc + ax * (f.strengthCfg.x * w * gust) + upDir * (f.strengthCfg.y * w) + turb;
              }
            }
          } else if (kind > 3.5 && kind < 4.5) {
            // gravityWell
            let dist = length(rel);
            if (dist < rMax && dist > 1e-4) {
              let w = evalFalloff(dist / rMax, f.kindCfg.y);
              if (w > 1e-5) {
                fieldAcc = fieldAcc - (rel / dist) * (f.strengthCfg.x * w);
              }
            }
          }
        }

        // Gravity + continuous field acceleration + mild linear damping + implicit quadratic air drag.
        vel = (vel + (fieldAcc - upDir * grav) * dt) * linDampBase;
        let speed = length(vel);
        if (speed > 0.25 && aeroDragK > 0.0) {
          vel = vel / (1.0 + aeroDragK * speed * dt);
        }
        angVel = clamp((angVel + fieldAngAcc * dt) * angDampBase, vec3f(-12.0), vec3f(12.0));
        pos = pos + vel * dt;

        // Quaternion integration: q' = normalize(q + 0.5 * dt * (w, 0) * q).
        let omegaQ = vec4f(angVel, 0.0);
        let dq = quatMul(omegaQ, quat) * (0.5 * dt);
        let nextQ = quat + dq;
        let qLen = length(nextQ);
        quat = select(vec4f(0.0, 0.0, 0.0, 1.0), nextQ / qLen, qLen > 1e-6);

        // Static building core AABB proxy collisions (keeps shards outside intact building core).
        var onSupport = false;
        for (var bi: u32 = 0u; bi < staticBoxCount; bi = bi + 1u) {
          let box = envData.staticBoxes[bi];
          let bMin = box.minRest.xyz;
          let bMax = box.maxFric.xyz;
          let closest = clamp(pos, bMin, bMax);
          let delta = pos - closest;
          let d2 = dot(delta, delta);
          if (d2 < collHalf * collHalf) {
            var n = vec3f(0.0, 0.0, 1.0);
            var pen = 0.0;
            if (d2 > 1e-8) {
              let d = sqrt(d2);
              n = delta / d;
              pen = collHalf - d;
            } else {
              // Inside box: push out along nearest face normal.
              let dx0 = pos.x - bMin.x;
              let dx1 = bMax.x - pos.x;
              let dy0 = pos.y - bMin.y;
              let dy1 = bMax.y - pos.y;
              let dz0 = pos.z - bMin.z;
              let dz1 = bMax.z - pos.z;
              var m = dx0;
              n = vec3f(-1.0, 0.0, 0.0);
              if (dx1 < m) { m = dx1; n = vec3f(1.0, 0.0, 0.0); }
              if (dy0 < m) { m = dy0; n = vec3f(0.0, -1.0, 0.0); }
              if (dy1 < m) { m = dy1; n = vec3f(0.0, 1.0, 0.0); }
              if (dz0 < m) { m = dz0; n = vec3f(0.0, 0.0, -1.0); }
              if (dz1 < m) { m = dz1; n = vec3f(0.0, 0.0, 1.0); }
              pen = m + collHalf;
            }
            pos = pos + n * pen;
            let vn = dot(vel, n);
            if (vn < 0.0) {
              let closing = -vn;
              let e = min(restitution, box.minRest.w);
              let imp = mass * (1.0 + e) * closing;
              if (imp > bestStaticImp) {
                bestStaticImp = imp;
                bestStaticSpeed = closing;
                bestStaticPt = closest;
              }
              let vTan = vel - n * vn;
              let bounceVn = select(0.0, closing * e, closing > 0.45);
              let mu = min(friction, box.maxFric.w);
              let tanScale = max(0.0, 1.0 - mu * (0.32 + closing * 0.08));
              vel = vTan * tanScale + n * bounceVn;
              angVel = angVel * max(0.0, 1.0 - mu * 0.4) + cross(n, vTan) * 0.12;
            }
            if (dot(n, upDir) > 0.65) {
              onSupport = true;
            }
          }
        }

        // Ground plane collision along the ENU Up axis.
        let heightAbove = dot(pos, upDir) - groundLevel;
        if (heightAbove <= collHalf) {
          onSupport = true;
          pos = pos + upDir * (collHalf - heightAbove);
          let vn = dot(vel, upDir);
          if (vn < 0.0) {
            let closing = -vn;
            let imp = mass * (1.0 + restitution) * closing;
            if (imp > bestStaticImp) {
              bestStaticImp = imp;
              bestStaticSpeed = closing;
              bestStaticPt = pos - upDir * collHalf;
            }
            let vTan = vel - upDir * vn;
            let bounceVn = select(0.0, closing * restitution, closing > 0.45);
            let tanScale = max(0.0, 1.0 - friction * (0.35 + closing * 0.12));
            vel = vTan * tanScale + upDir * bounceVn;
            angVel = angVel * max(0.0, 1.0 - friction * 0.55);
            if (closing < 0.45 && length(vTan) < 0.25) {
              angVel = angVel * 0.65;
            }
          }
        }

        let linSpeed = length(vel);
        let angSpeed = length(angVel);
        if (onSupport && fieldCount == 0u && linSpeed < simParams.sleepCfg.x && angSpeed < simParams.sleepCfg.y) {
          sleepTimer = sleepTimer + dt;
          if (sleepTimer >= simParams.sleepCfg.z) {
            vel = vec3f(0.0);
            angVel = vec3f(0.0);
            physState = 2.0;
            break;
          }
        } else {
          sleepTimer = 0.0;
        }
      }

      if (bestStaticImp > 0.0) {
        recordGpuImpact(pieceIdx, STATIC_SLOT_ID, bestStaticImp, bestStaticSpeed, bestStaticPt, true);
      }

      isAwake = select(0u, 1u, physState < 1.5);

      stateBuf.slots[dstBase] = vec4f(pos, sleepTimer);
      stateBuf.slots[dstBase + 1u] = vec4f(vel, physState);
      stateBuf.slots[dstBase + 2u] = quat;
      stateBuf.slots[dstBase + 3u] = vec4f(angVel, 0.0);

      writeRigidMatrix(currMatSlot, pieceIdx, quat, pos);
      if (forcePrevSame) {
        copyRigidMatrix(currMatSlot, prevMatSlot, pieceIdx);
      }
    }

    // 4. Register every alive piece's final ENU position into next frame's spatial hash grid.
    if (alive && physState >= 0.5) {
      let cell = vec3i(floor(pos * invCell));
      let bucket = hashCell(cell.x, cell.y, cell.z);
      let dstCountIdx = dstSlot * GRID_BUCKETS + bucket;
      let occIdx = atomicAdd(&gridBuf.counts[dstCountIdx], 1u);
      if (occIdx < GRID_BUCKET_CAP) {
        gridBuf.entries[dstSlot * GRID_BUCKETS * GRID_BUCKET_CAP + bucket * GRID_BUCKET_CAP + occIdx] = pieceIdx;
      }
    }
  }

  if (isAwake != 0u) {
    atomicAdd(&wgAwakeCount, 1u);
  }
  workgroupBarrier();

  if (lid == 0u) {
    let wgTotal = atomicLoad(&wgAwakeCount);
    if (wgTotal > 0u) {
      atomicAdd(&stateBuf.activeCount, wgTotal);
    }
    if (gid.x == 0u) {
      stateBuf.wakeRevision = bitcast<u32>(simParams.sleepCfg.w);
      stateBuf.simTick = simParams.frameInfo.z;
    }
  }
}
