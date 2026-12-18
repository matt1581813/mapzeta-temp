// Pure-GPU 262,144-shard shatter spawn & 6-DOF tornado/blast rigid-body compute shaders.
// Zero CPU mesh slicing, zero per-frame readbacks; shares MassUniforms directly with FeatureTransformProgram.

struct ShatterStepParams {
  // x: baseSimTime, y: fixedDt, z: subSteps (f32), w: maxShards (f32)
  timing: vec4f,
  // x: subStepsU32, y: maxShardsMask (262143u), z: frameSerial, w: clearMode (0=normal, 1=clearAll)
  flags: vec4u,
}

// MassUniforms and ShatterShard are prepended from gpuShatterCommon.wgsl.
struct GpuDestructionMaterialEntry {
  // x: densityTons, y: windBondFactor, z: brittleness, w: fractureTypeCode
  m0: vec4f,
  // x: restitution, y: friction, z: dragScale, w: shatterBurstScale
  m1: vec4f,
}

struct ShatterSpawnEvent {
  // xyz: worldPos - originEcef (m), w: bitcast<f32>(shardCount | (materialClass << 8u))
  posAndMeta: vec4f,
  // xyz: worldHalfExtents (m), w: bitcast<f32>(seed)
  extAndSeed: vec4f,
  // xyz: initialVelWorld (m/s), w: burstScale
  velAndBurst: vec4f,
  // xyz: worldUp hint, w: worldRadius
  axisAndRadius: vec4f,
}

struct ShatterSpawnQueue {
  count: atomic<u32>,
  capacity: u32,
  pad0: u32,
  pad1: u32,
  events: array<ShatterSpawnEvent>,
}

struct ShatterPoolHeader {
  writeCursor: atomic<u32>,
  spawnedPanels: atomic<u32>,
  activeShards: atomic<u32>,
  airborneShards: atomic<u32>,
}

@group(0) @binding(0) var<uniform> sp: ShatterStepParams;
@group(0) @binding(1) var<uniform> u: MassUniforms;
@group(0) @binding(2) var<storage, read_write> spawnQueue: ShatterSpawnQueue;
@group(0) @binding(3) var<storage, read_write> poolHeader: ShatterPoolHeader;
@group(0) @binding(4) var<storage, read_write> shards: array<ShatterShard>;
@group(0) @binding(5) var<storage, read_write> visibleIds: array<u32>;
@group(0) @binding(6) var<storage, read_write> indirectArgs: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read> materialTable: array<GpuDestructionMaterialEntry>;

struct EnuBasis {
  east: vec3f,
  north: vec3f,
  up: vec3f,
  groundZ: f32,
}

// pcgHash/hash01/hashVec3Signed and mzQuatMul/mzIntegrateQuat are prepended from render/gpu/shaderLibrary/.

fn gsBuildBasis() -> EnuBasis {
  if (u.basisEast.w > 0.5) {
    return EnuBasis(u.basisEast.xyz, u.basisNorth.xyz, u.basisUp.xyz, u.basisNorth.w);
  }
  return EnuBasis(
    vec3f(1.0, 0.0, 0.0),
    vec3f(0.0, 1.0, 0.0),
    vec3f(0.0, 0.0, 1.0),
    u.basisNorth.w
  );
}

fn gsWorldToEnu(v: vec3f, basis: EnuBasis) -> vec3f {
  return vec3f(dot(v, basis.east), dot(v, basis.north), dot(v, basis.up));
}

fn gsTornadoContact(simTime: f32) -> vec3f {
  let elapsed = max(0.0, simTime - u.metaSeed.y);
  let theta = 0.45 + elapsed * u.vortexGeom.y;
  let orbitR = u.vortexGeom.x;
  let minZ = u.targetSpec.z;
  let maxZ = min(u.targetSpec.w, max(u.basisUp.w, minZ + 80.0));
  let span = max(maxZ - minZ - 45.0, 40.0);
  let cycle = (elapsed * max(u.detachSpec.z, 5.0)) / span;
  let saw = cycle - floor(cycle * 0.5) * 2.0;
  let tri = select(2.0 - saw, saw, saw <= 1.0);
  let stripZ = minZ + 25.0 + tri * span;
  return vec3f(
    u.vortexShape.x + cos(theta) * orbitR,
    u.vortexShape.y + sin(theta) * orbitR,
    stripZ
  );
}

@compute @workgroup_size(64)
fn spawnShatterShards(@builtin(global_invocation_id) gid: vec3u) {
  let evIdx = gid.x;
  let evCount = min(atomicLoad(&spawnQueue.count), spawnQueue.capacity);
  if (evIdx >= evCount) {
    return;
  }
  let ev = spawnQueue.events[evIdx];
  let packedMeta = bitcast<u32>(ev.posAndMeta.w);
  let shardCount = clamp(packedMeta & 0xffu, 1u, 16u);
  let matClass = (packedMeta >> 8u) & 0xffu;
  let matSlot = min((packedMeta >> 24u) & 0xffu, 255u);
  let matEntry = materialTable[matSlot];
  let matDensity = max(matEntry.m0.x, 0.1);
  let matBrittleness = clamp(matEntry.m0.z, 0.0, 1.0);
  let matFracType = u32(matEntry.m0.w + 0.5);
  let matBurstScale = clamp(matEntry.m1.w, 0.25, 2.6);
  let densityKick = clamp(pow(2.5 / matDensity, 0.35), 0.45, 1.85);
  let baseSeed = bitcast<u32>(ev.extAndSeed.w) ^ (sp.flags.z * 747796405u);
  let burstScale = clamp(ev.velAndBurst.w, 0.25, 3.0);

  atomicAdd(&poolHeader.spawnedPanels, 1u);

  let basis = gsBuildBasis();
  let centerEnu = gsWorldToEnu(ev.posAndMeta.xyz, basis);
  let velBaseEnu = gsWorldToEnu(ev.velAndBurst.xyz, basis);

  // Project panel half-extents into ENU to determine physical pane span while preserving crisp glass thinness.
  let rawExt = abs(ev.extAndSeed.xyz);
  let extEnu = vec3f(
    dot(abs(basis.east), rawExt),
    dot(abs(basis.north), rawExt),
    dot(abs(basis.up), rawExt)
  );
  let horizSpan = max(extEnu.x, extEnu.y);
  let vertSpan = max(extEnu.z, 0.35);
  let paneSpanA = clamp(max(horizSpan, vertSpan) * 2.0, 0.9, 6.0);
  let paneSpanB = clamp(min(max(horizSpan, 0.45), vertSpan) * 2.0, 0.7, 4.5);
  let invSqrtK = 1.0 / sqrt(f32(shardCount));

  // Local tangent frame aligned to the outward facade normal at the panel location.
  let radLen = length(centerEnu.xy);
  let outN = select(vec2f(1.0, 0.0), centerEnu.xy / radLen, radLen > 0.5);
  let tanXY = vec2f(-outN.y, outN.x);

  for (var k = 0u; k < shardCount; k = k + 1u) {
    let kSeed = baseSeed ^ ((k + 1u) * 2654435761u);
    let rVec = hashVec3Signed(kSeed);
    let rSize0 = hash01(kSeed ^ 0x1b873593u);
    let rSize1 = hash01(kSeed ^ 0x85ebca6bu);
    let rSize2 = hash01(kSeed ^ 0xc2b2ae35u);
    let rTint = hash01(kSeed ^ 0x27d4eb2du);

    // Distribute fractured shards across the parent pane's 2D face so each panel visibly splits into distinct sharp pieces.
    let angle = (f32(k) + 0.5 + 0.4 * rVec.x) * (6.2831853 / f32(shardCount));
    let radialFrac = 0.22 + 0.52 * hash01(kSeed ^ 0x165667b1u);
    let localU = cos(angle) * radialFrac * max(horizSpan, 0.55);
    let localV = sin(angle) * radialFrac * max(vertSpan, 0.55);
    let localOut = (0.12 + 0.25 * abs(rVec.z)) * burstScale;
    let spawnPos = centerEnu + vec3f(
      tanXY.x * localU + outN.x * localOut,
      tanXY.y * localU + outN.y * localOut,
      localV
    );

    // Radial micro-burst velocity separates newly shattered shards calibrated by material brittleness & density.
    let burstDir = normalize(vec3f(
      tanXY.x * cos(angle) * 0.8 + outN.x * (0.55 + 0.45 * abs(rVec.z)),
      tanXY.y * cos(angle) * 0.8 + outN.y * (0.55 + 0.45 * abs(rVec.z)),
      sin(angle) * 0.65 + 0.25 * rVec.y
    ));
    let effBurst = clamp(burstScale * (0.55 + 0.45 * matBurstScale) * densityKick, 0.25, 3.2);
    let burstSpd = (3.4 + 5.8 * rSize0) * effBurst;
    let initVel = velBaseEnu + burstDir * burstSpd;

    // Initial orientation roughly aligned with the curtain wall plane plus sharp fracture kick.
    let yaw = atan2(outN.y, outN.x) + rVec.x * 0.65;
    let pitch = rVec.y * 0.75;
    let roll = angle + rVec.z * 0.85;
    let cy = cos(yaw * 0.5);
    let sy = sin(yaw * 0.5);
    let cp = cos(pitch * 0.5);
    let sp0 = sin(pitch * 0.5);
    let cr = cos(roll * 0.5);
    let sr = sin(roll * 0.5);
    var initQ = vec4f(
      sr * cp * cy - cr * sp0 * sy,
      cr * sp0 * cy + sr * cp * sy,
      cr * cp * sy - sr * sp0 * cy,
      cr * cp * cy + sr * sp0 * sy
    );
    let qLen = length(initQ);
    initQ = select(vec4f(0.0, 0.0, 0.0, 1.0), initQ / qLen, qLen > 1e-5);
    if (initQ.w < 0.0) {
      initQ = -initQ;
    }

    // Shape & dimension differentiation driven directly by material fractureType & brittleness:
    // radial (glass/tempered) -> crisp sharp wedges; sheet (laminated) -> wide torn sheets;
    // splinter -> elongated strips; chunk -> thick volumetric blocks.
    var wScale = 1.08 - 0.36 * matBrittleness;
    var hScale = 1.05 - 0.34 * matBrittleness;
    var tMin = 0.024;
    var tRange = 0.038;
    var angScale = 0.78 + 0.62 * matBrittleness;
    if (matFracType == 3u) {
      wScale = 1.65 - 0.32 * matBrittleness;
      hScale = 1.52 - 0.28 * matBrittleness;
      tMin = 0.052;
      tRange = 0.042;
      angScale = 0.46 + 0.32 * matBrittleness;
    } else if (matFracType == 2u) {
      wScale = 1.52;
      hScale = 0.44;
      tMin = 0.048;
      tRange = 0.045;
      angScale = 0.72 + 0.38 * matBrittleness;
    } else if (matFracType == 1u) {
      wScale = 0.92 - 0.22 * matBrittleness;
      hScale = 0.88 - 0.2 * matBrittleness;
      tMin = 0.14;
      tRange = 0.18;
      angScale = 0.56 + 0.42 * matBrittleness;
    }
    let angVel = rVec * vec3f(8.2, 8.2, 10.2) * angScale;
    let shardW = clamp(paneSpanA * invSqrtK * wScale * (0.58 + 0.68 * rSize0), 0.28, 3.6);
    let shardH = clamp(paneSpanB * invSqrtK * hScale * (0.52 + 0.72 * rSize1), 0.24, 3.2);
    let shardT = clamp(tMin + tRange * rSize2, 0.022, 0.36);
    let tmplId = pcgHash(kSeed ^ 0x517cc1b7u) % 10u;
    let shardMeta = (tmplId & 0xffu) | ((matClass & 0xffu) << 8u) | ((matSlot & 0xffu) << 24u);

    let slot = atomicAdd(&poolHeader.writeCursor, 1u) & sp.flags.y;
    shards[slot] = ShatterShard(
      vec4f(spawnPos, 1.0),
      vec4f(initVel, 0.0),
      initQ,
      vec4f(angVel, bitcast<f32>(shardMeta)),
      vec4f(shardW, shardH, shardT, rTint)
    );
  }
}

@compute @workgroup_size(64)
fn stepShatterShards(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  let maxCount = sp.flags.y + 1u;
  if (idx >= maxCount) {
    return;
  }

  if (sp.flags.w != 0u) {
    shards[idx].posState = vec4f(0.0);
    shards[idx].velSleep = vec4f(0.0);
    shards[idx].quat = vec4f(0.0, 0.0, 0.0, 1.0);
    shards[idx].angVelMeta = vec4f(0.0);
    shards[idx].scaleTint = vec4f(0.0);
    return;
  }

  let windMode = u.simControl.w;
  let isTornadoOn = windMode > 0.5 && windMode < 1.5;

  // Populate secondary indirect draw arguments (offset 16B) for 3D vortex streamlines strictly on GPU.
  if (idx == 0u) {
    let rawCount = u32(max(u.streamlineSpec.x, 0.0) + 0.5);
    let slCount = select(0u, min(rawCount, 1024u), isTornadoOn);
    atomicStore(&indirectArgs[4u], 90u);
    atomicStore(&indirectArgs[5u], slCount);
    atomicStore(&indirectArgs[6u], 0u);
    atomicStore(&indirectArgs[7u], 0u);
  }

  var shard = shards[idx];
  var state = shard.posState.w;
  if (state < 0.5) {
    return;
  }

  let basis = gsBuildBasis();
  var pos = shard.posState.xyz;
  var vel = shard.velSleep.xyz;
  var sleepTimer = shard.velSleep.w;
  var quat = shard.quat;
  var angVel = shard.angVelMeta.xyz;
  let subSteps = min(sp.flags.x, 8u);
  let fixedDt = max(sp.timing.y, 1e-4);
  let gravity = max(u.simControl.x, 0.0);
  let shardMetaU32 = bitcast<u32>(shard.angVelMeta.w);
  let matSlot = min((shardMetaU32 >> 24u) & 0xffu, 255u);
  let matEntry = materialTable[matSlot];
  let matDensity = max(matEntry.m0.x, 0.1);
  let aeroMassFactor = clamp(pow(2.5 / matDensity, 0.55), 0.28, 2.4);
  let matRest = clamp(matEntry.m1.x, 0.0, 0.95);
  let matFric = clamp(matEntry.m1.y, 0.05, 2.0);
  let matDrag = clamp(matEntry.m1.z, 0.2, 4.0);
  let thinAeroFactor = clamp(0.048 / max(shard.scaleTint.z, 0.02), 0.45, 1.55);
  let dragScale = clamp(u.simControl.y * matDrag * thinAeroFactor, 0.1, 6.0);
  let hRand = hashVec3Signed((idx * 2654435761u) ^ 0x94d049bbu);

  if (state > 1.5 && isTornadoOn) {
    state = 1.0;
    sleepTimer = 0.0;
    vel.z = max(vel.z, 3.0);
  }

  if (state > 0.5 && state < 1.5 && subSteps > 0u) {
    for (var s = 0u; s < subSteps; s = s + 1u) {
      let simTime = sp.timing.x + f32(s) * fixedDt;
      var acc = vec3f(0.0, 0.0, -gravity);

      if (isTornadoOn) {
        let contact = gsTornadoContact(simTime);
        let funnelXY = contact.xy;
        let relXY = pos.xy - funnelXY;
        let r = length(relXY);
        let curH = max(0.0, pos.z - basis.groundZ);
        let ceilH = max(u.basisUp.w, 60.0);
        let hNorm = clamp(curH / ceilH, 0.0, 1.35);
        let funnelSpread = clamp(u.vortexShape.z, 0.35, 3.0);
        let baseCoreR = clamp(u.vortexShape.w, 16.0, 140.0);
        // Proportionally wide conical tornado funnel matching 528m tower scale: tight eyewall near ground, flaring wide aloft.
        let flare = pow(clamp(hNorm, 0.0, 1.15), 1.35);
        let coreR = baseCoreR + flare * 76.0 * funnelSpread;
        let vortexR = max(u.vortexGeom.z, coreR * 2.25 + 125.0 * funnelSpread);
        if (r < vortexR) {
          let safeR = max(r, 1e-3);
          let rad = relXY / safeR;
          let tang = vec2f(-rad.y, rad.x);
          let tDist = clamp(r / vortexR, 0.0, 1.0);
          let falloff = 1.0 - tDist * tDist * (3.0 - 2.0 * tDist);
          let rankine = select(coreR / max(r, coreR), r / coreR, r < coreR);
          let swirlAcc = u.vortexCore.x * falloff * (0.28 + 0.72 * rankine) * aeroMassFactor;
          acc.x = acc.x + tang.x * swirlAcc;
          acc.y = acc.y + tang.y * swirlAcc;

          // Low-altitude inflow pulls ground debris into the funnel; mid-to-upper centrifugal flare
          // flings shards horizontally outward into wide trailing vortex plumes.
          let eyeR = coreR * 0.68;
          let inflowH = 1.0 - smoothstep(0.14, 0.62, hNorm);
          let outflowH = smoothstep(0.28, 0.86, hNorm) * funnelSpread;
          let shardEscape = 0.55 + 0.85 * abs(hRand.x);
          if (r < eyeR) {
            let pushOut = u.vortexCore.z * (0.95 + 0.5 * outflowH) * (1.0 - r / eyeR) * aeroMassFactor;
            acc.x = acc.x + rad.x * pushOut;
            acc.y = acc.y + rad.y * pushOut;
          } else {
            let pullIn = u.vortexCore.z * falloff * (0.12 + 0.78 * inflowH) * clamp((r - eyeR) / max(coreR, 20.0), 0.14, 0.92);
            let flingOut = u.vortexCore.x * 0.3 * falloff * outflowH * shardEscape;
            let radNet = (flingOut - pullIn) * aeroMassFactor;
            acc.x = acc.x + rad.x * radNet;
            acc.y = acc.y + rad.y * radNet;
          }

          var liftTaper = 1.0;
          if (hNorm > 0.66) {
            let uCeil = clamp((hNorm - 0.66) / 0.26, 0.0, 1.0);
            liftTaper = 1.0 - uCeil * uCeil * (3.0 - 2.0 * uCeil);
          }
          let ringBoost = 0.4 + 0.6 * clamp(1.0 - abs(r - coreR) / vortexR, 0.0, 1.0);
          acc.z = acc.z + u.vortexCore.y * falloff * liftTaper * ringBoost * aeroMassFactor;
          if (hNorm > 0.94) {
            acc.z = acc.z - gravity * 0.75 * (hNorm - 0.94) * 4.0;
          }

          let ph = pos * 0.028 + vec3f(simTime * 2.0, -simTime * 1.55, simTime * 1.25) + hRand * 3.14159;
          let turb = vec3f(
            sin(ph.x + cos(ph.y * 1.3)),
            cos(ph.y + sin(ph.z * 1.1)),
            sin(ph.z * 0.9 + cos(ph.x * 1.2)) * 0.68
          );
          acc = acc + turb * (u.vortexCore.w * 1.15 * falloff * aeroMassFactor);
          angVel = angVel + vec3f(turb.y, -turb.x, turb.z) * (2.4 * falloff * aeroMassFactor * fixedDt);
        }
      }

      // Optional SceneWindHub @group(1) aerodynamic coupling (0 storage buffers; no-op when unattached/off/solid).
      let sceneWind = gsEvalSceneWindEnu(pos, basis);
      if (sceneWind.w > 0.5) {
        let relWind = sceneWind.xyz - vel;
        let relSpd = length(relWind);
        let windDragAcc = relWind * ((0.22 + 0.018 * relSpd) * dragScale * aeroMassFactor);
        acc = acc + windDragAcc;
        angVel = angVel + cross(relWind, vec3f(hRand.x, hRand.y, hRand.z)) * (0.045 * aeroMassFactor * fixedDt);
      }

      vel = vel + acc * fixedDt;

      // Thin glass shards experience balanced aerodynamic drag so outer centrifugal plumes arc smoothly wide.
      let speed = length(vel);
      let dragFactor = 1.0 / (1.0 + (0.14 * dragScale + 0.0135 * dragScale * speed) * fixedDt);
      vel = vel * dragFactor;
      let maxSpd = max(86.0, u.streamlineColor.z * 0.98);
      let clampedSpeed = length(vel);
      if (clampedSpeed > maxSpd) {
        vel = vel * (maxSpd / clampedSpeed);
      }

      pos = pos + vel * fixedDt;

      // Inset structural core cylinder repulsion keeps shattered glass outside the building skeleton.
      let coreRad = u.vortexGeom.w;
      let curHeight = pos.z - basis.groundZ;
      if (coreRad > 1.0 && curHeight > 2.0 && curHeight < u.basisUp.w + 55.0) {
        let rTower = length(pos.xy);
        let minR = coreRad + max(shard.scaleTint.x, shard.scaleTint.y) * 0.35 + 0.5;
        if (rTower < minR) {
          let outN = select(
            normalize(vec2f(hRand.x, hRand.y) + vec2f(1e-4, 0.0)),
            pos.xy / max(rTower, 1e-4),
            rTower > 0.1
          );
          pos.x = outN.x * minR;
          pos.y = outN.y * minR;
          let vn = dot(vel.xy, outN);
          if (vn < 0.0) {
            vel.x = vel.x - 1.25 * vn * outN.x;
            vel.y = vel.y - 1.25 * vn * outN.y;
          }
        }
      }

      // Ground bounce, slide friction, and automatic sleep transition driven by per-shard MaterialTable slot.
      let halfH = clamp(min(shard.scaleTint.x, shard.scaleTint.y) * 0.25, 0.08, 0.65);
      let floorZ = basis.groundZ + halfH;
      let onGround = pos.z <= floorZ;
      if (onGround) {
        pos.z = floorZ;
        if (vel.z < -2.0) {
          vel.z = -vel.z * matRest;
          let slipKeep = clamp(1.0 - matFric * 0.45, 0.25, 0.96);
          vel.x = vel.x * slipKeep;
          vel.y = vel.y * slipKeep;
          angVel = angVel * 0.72;
        } else {
          vel.z = 0.0;
          let fric = max(0.0, 1.0 - (3.0 + matFric * 5.5) * fixedDt);
          vel.x = vel.x * fric;
          vel.y = vel.y * fric;
          angVel = angVel * max(0.0, 1.0 - (3.5 + matFric * 5.5) * fixedDt);
        }
      }

      let angDamp = 1.0 / (1.0 + 0.35 * dragScale * fixedDt);
      angVel = angVel * angDamp;
      let wMag = length(angVel);
      if (wMag > 11.5) {
        angVel = angVel * (11.5 / wMag);
      }
      quat = mzIntegrateQuat(quat, angVel, fixedDt);

      if (!isTornadoOn && onGround && length(vel) < 0.45 && length(angVel) < 0.4) {
        sleepTimer = sleepTimer + fixedDt;
        if (sleepTimer >= 0.45) {
          state = 2.0;
          vel = vec3f(0.0);
          angVel = vec3f(0.0);
          break;
        }
      } else {
        sleepTimer = 0.0;
      }
    }

    shards[idx].posState = vec4f(pos, state);
    shards[idx].velSleep = vec4f(vel, sleepTimer);
    shards[idx].quat = quat;
    shards[idx].angVelMeta = vec4f(angVel, shard.angVelMeta.w);
  }

  atomicAdd(&poolHeader.activeShards, 1u);
  if (state < 1.5) {
    atomicAdd(&poolHeader.airborneShards, 1u);
  }
  let visSlot = atomicAdd(&indirectArgs[1u], 1u);
  visibleIds[visSlot] = idx;
}
