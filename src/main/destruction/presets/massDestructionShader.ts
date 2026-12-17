import { Cartesian3 } from '@cesium/core';
import type {
  MassDestructionRuntimePatch,
  NormalizedMassDestructionOptions,
} from '../../../shared/destruction/MassDestructionProtocol.js';
import type { FeatureTransformUniformType } from '../../../shared/protocol/FeatureTransformProgramProtocol.js';
import { extractOrthonormalEnuBasis } from '../../../shared/rigidBody/RigidBodyFrame.js';

const EARTH_GRAVITY = 9.81;

/** Compact std140 uniform schema (15 x vec4f = 240 bytes) driving GPU Feature-level mass destruction, 262K shatter pool & 3D vortex streamlines. */
export const MASS_DESTRUCTION_UNIFORM_SCHEMA: Readonly<Record<string, FeatureTransformUniformType>> =
  Object.freeze({
    basisEast: 'vec4f',
    basisNorth: 'vec4f',
    basisUp: 'vec4f',
    targetSpec: 'vec4f',
    scopeVolume: 'vec4f',
    detachSpec: 'vec4f',
    vortexCore: 'vec4f',
    vortexGeom: 'vec4f',
    simControl: 'vec4f',
    metaSeed: 'vec4f',
    shatterSpec: 'vec4f',
    vortexShape: 'vec4f',
    streamlineSpec: 'vec4f',
    streamlineColor: 'vec4f',
    materialPhys: 'vec4f',
  });

/** Shared WGSL math helpers for ENU projection, quaternion integration, and sweeping tornado column geometry. */
export const MASS_DESTRUCTION_HELPERS_WGSL = `
struct EnuFrame {
  east: vec3f,
  north: vec3f,
  up: vec3f,
  groundZ: f32,
}

fn mdBuildFrame(ctx: FeatureContext, u: UserUniforms) -> EnuFrame {
  if (u.basisEast.w > 0.5) {
    return EnuFrame(u.basisEast.xyz, u.basisNorth.xyz, u.basisUp.xyz, u.basisNorth.w);
  }
  let upLen = length(ctx.worldUp);
  let upDir = select(vec3f(0.0, 0.0, 1.0), ctx.worldUp / upLen, upLen > 1e-5);
  let refAxis = select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(upDir.z) > 0.95);
  let eastDir = normalize(cross(refAxis, upDir));
  let northDir = normalize(cross(upDir, eastDir));
  let estGround = -max(ctx.layerScale, 40.0) * 1.35 + u.basisNorth.w;
  return EnuFrame(eastDir, northDir, upDir, estGround);
}

fn mdWorldToEnu(v: vec3f, basis: EnuFrame) -> vec3f {
  return vec3f(dot(v, basis.east), dot(v, basis.north), dot(v, basis.up));
}

fn mdEnuToWorld(v: vec3f, basis: EnuFrame) -> vec3f {
  return basis.east * v.x + basis.north * v.y + basis.up * v.z;
}

// mzQuatMul / mzIntegrateQuat are provided by FeatureTransformShaderCompiler (render/gpu/shaderLibrary/quaternion.wgsl).

fn mdMatchMaterial(materialClass: u32, matCode: f32) -> bool {
  if (matCode < 1.5) {
    return materialClass == FEATURE_MATERIAL_TRANSLUCENT;
  }
  if (matCode < 2.5) {
    return materialClass == FEATURE_MATERIAL_OPAQUE || materialClass == FEATURE_MATERIAL_MASKED;
  }
  return true;
}

// Compute the live 3D tornado column contact center (xy = orbiting column center, z = spiral peeling elevation).
// Matches MassDestructionPreset.computeTornadoContactPoint 1:1 so GPU features and hybrid shards peel from the exact same contact zone.
fn mdTornadoContact(simTime: f32, u: UserUniforms) -> vec3f {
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
`;

/** Persistent per-feature state layout (4 x vec4f = 64 bytes/feature):
 * s0 = vec4f(dispEnu.xyz, stateFlag)   stateFlag: 0=attached, 1=airborne, 2=settled
 * s1 = vec4f(velEnu.xyz, detachTime)
 * s2 = vec4f(quatEnu.xyzw)             identity (0, 0, 0, 1)
 * s3 = vec4f(angVelEnu.xyz, sleepTimer)
 */
export const MASS_DESTRUCTION_INIT_WGSL = `
fn initFeatureState(ctx: FeatureContext, u: UserUniforms) -> FeatureState {
  return FeatureState(
    vec4f(0.0, 0.0, 0.0, 0.0),
    vec4f(0.0, 0.0, 0.0, 0.0),
    vec4f(0.0, 0.0, 0.0, 1.0),
    vec4f(0.0, 0.0, 0.0, 0.0)
  );
}
`;

/** Fixed-step GPU rigid-body physics for full-building curtain-wall tornado stripping & mass blast. */
export const MASS_DESTRUCTION_STEP_WGSL = `
fn stepFeature(ctx: FeatureContext, u: UserUniforms, stateIn: FeatureState) -> FeatureStepResult {
  var st = stateIn;
  var featOut = defaultFeatureOutput();
  let basis = mdBuildFrame(ctx, u);
  let p0 = mdWorldToEnu(ctx.worldPos, basis);
  let relH = p0.z - basis.groundZ;

  var disp = st.s0.xyz;
  var phase = st.s0.w;
  var vel = st.s1.xyz;
  var detachTime = st.s1.w;
  var quat = st.s2;
  var angVel = st.s3.xyz;
  var sleepTimer = st.s3.w;

  let windMode = u.simControl.w;
  let isTornadoOn = windMode > 0.5 && windMode < 1.5;
  let isBlastOn = windMode >= 1.5;
  let dt = max(ctx.deltaTime, 1e-4);
  let seedBits = u32(max(u.metaSeed.x, 0.0));
  let hSelect = hash01(ctx.seed ^ seedBits ^ 0x51f15e1du);
  let hBond = hash01(ctx.seed ^ seedBits ^ 0x2c1b3c6du);
  let hRand = hashVec3Signed(ctx.seed ^ seedBits ^ 0x94d049bbu);

  let matOk = mdMatchMaterial(ctx.materialClass, u.targetSpec.x);
  let detachRatio = clamp(u.targetSpec.y, 0.0, 1.0);
  let ratioOk = detachRatio >= 0.999 || hSelect < detachRatio;
  let heightOk = relH >= u.targetSpec.z && relH <= u.targetSpec.w;
  var volOk = true;
  if (u.scopeVolume.w > 0.0) {
    volOk = length(p0 - u.scopeVolume.xyz) <= u.scopeVolume.w;
  }
  let eligible = matOk && ratioOk && heightOk && volOk;

  // Already shattered in-place into GPU sharp glass shards: keep original whole panel hardware-culled at zero cost.
  if (phase > 2.5) {
    let keepSentinel = ctx.localId == 0u && isTornadoOn;
    featOut.scale = vec3f(0.0);
    featOut.canSleep = select(1u, 0u, keepSentinel);
    return makeStepResult(featOut, st);
  }

  // Wake settled panels if tornado wind is active again.
  if (phase > 1.5 && isTornadoOn) {
    phase = 1.0;
    sleepTimer = 0.0;
    vel.z = max(vel.z, 2.5);
  }

  // Evaluate localized detachment trigger for still-attached eligible panels.
  // While phase == 0, st.s1.w (detachTime variable) accumulates localized wind fatigue inside the sweeping tornado column.
  if (phase < 0.5) {
    let keepSentinelAwake = ctx.localId == 0u && (isTornadoOn || (isBlastOn && max(0.0, ctx.time - u.metaSeed.y) <= 0.4));
    if (!eligible) {
      featOut.canSleep = select(1u, 0u, keepSentinelAwake);
      return makeStepResult(featOut, st);
    }
    var shouldDetach = false;
    let instantMode = u.detachSpec.x >= 0.5;
    let sweepElapsed = max(0.0, ctx.time - u.metaSeed.y);
    let contact = mdTornadoContact(ctx.time, u);
    let matBond = max(u.materialPhys.x, 0.15);
    if (isBlastOn) {
      let stagger = hBond * 0.08 * clamp(u.detachSpec.w, 0.0, 1.0);
      let fromBlast = p0 - u.scopeVolume.xyz;
      let blastFalloff = clamp(1.0 - length(fromBlast) / max(u.scopeVolume.w * 1.4, 240.0), 0.35, 1.0);
      let blastOverload = (max(u.simControl.z, 4.0) * blastFalloff) / (5.0 * matBond);
      if (sweepElapsed >= stagger && sweepElapsed <= 0.35 && blastOverload >= (0.65 + 0.7 * hBond)) {
        shouldDetach = true;
      }
    } else if (isTornadoOn) {
      if (instantMode) {
        let stagger = hBond * 0.16 * clamp(u.detachSpec.w, 0.0, 1.0);
        let windSpd = max(u.streamlineColor.z, 1.0);
        let qPeakKpa = 0.00104125 * windSpd * windSpd * 1.16;
        let strengthKpa = max(0.5, matBond * 5.0);
        if (sweepElapsed >= stagger && qPeakKpa >= strengthKpa * 0.78) {
          shouldDetach = true;
        }
      } else {
        // Strictly localized tornado eyewall contact driven by real dynamic wind pressure q = 0.5 * rho * Cp * V^2 (kPa)
        // versus the glass material's physical detachment strength (strengthKpa = matBond * 5.0 kPa).
        let stripR = max(u.metaSeed.z, clamp(u.vortexShape.w * 0.95, 24.0, 96.0));
        let stripHalfH = max(u.metaSeed.w * 0.5, 18.0);
        let dXY = length(p0.xy - contact.xy);
        let dZ = abs(relH - contact.z);
        if (dXY < stripR && dZ < stripHalfH) {
          let rNorm = 1.0 - dXY / stripR;
          let zNorm = 1.0 - dZ / stripHalfH;
          let rProfile = rNorm * rNorm * (3.0 - 2.0 * rNorm);
          let zProfile = zNorm * zNorm * (3.0 - 2.0 * zNorm);
          // Rankine eyewall keeps near-peak wind pressure across the active contact ring before rolling off at stripR.
          let wallEnv = pow(max(rProfile, 1e-4), 0.35);
          let zEnv = 0.78 + 0.22 * zProfile;
          let windSpd = max(u.streamlineColor.z, 1.0);
          let qBaseKpa = 0.00104125 * windSpd * windSpd;
          let qLocalKpa = qBaseKpa * wallEnv * zEnv * 1.16;
          let strengthKpa = max(0.5, matBond * 5.0);
          let jitter = clamp(u.detachSpec.w, 0.0, 1.0);
          let yieldKpa = strengthKpa * (0.78 + 0.44 * jitter * hBond);
          if (qLocalKpa > yieldKpa) {
            let overload = (qLocalKpa - yieldKpa) / max(yieldKpa, 1.0);
            detachTime = detachTime + (0.45 + overload * 2.6) * wallEnv * dt * 2.6;
            let fatigueLimit = max(0.06, u.detachSpec.y * (0.28 + 1.25 * jitter * hBond));
            if (detachTime >= fatigueLimit) {
              shouldDetach = true;
            }
          } else {
            detachTime = max(0.0, detachTime - dt * 0.45);
          }
        } else {
          detachTime = max(0.0, detachTime - dt * 0.25);
        }
      }
    }

    if (shouldDetach) {
      phase = 1.0;
      detachTime = ctx.time;
      sleepTimer = 0.0;
      let radialLen = length(p0.xy);
      let outDirXY = select(normalize(vec2f(hRand.x, hRand.y) + vec2f(1e-4, 0.0)), p0.xy / radialLen, radialLen > 0.5);
      if (isBlastOn) {
        let fromCenter = p0 - u.scopeVolume.xyz;
        let distC = length(fromCenter);
        let dir3 = select(
          normalize(vec3f(outDirXY.x, outDirXY.y, 0.35)),
          fromCenter / distC,
          distC > 0.5
        );
        let falloff = clamp(1.0 - distC / max(u.scopeVolume.w * 1.4, 240.0), 0.35, 1.0);
        let imp = max(u.simControl.z, 4.0) * falloff * (0.72 + 0.56 * hBond);
        vel = dir3 * imp + vec3f(hRand.x * 4.0, hRand.y * 4.0, 4.0 + 5.0 * abs(hRand.z));
      } else {
        // Pull torn panel cleanly off the facade and sling it tangentially into the orbiting tornado column.
        let relF = p0.xy - contact.xy;
        let relFLen = length(relF);
        let radF = select(outDirXY, relF / relFLen, relFLen > 0.5);
        let tangF = vec2f(-radF.y, radF.x);
        let peelDir = normalize(outDirXY * 0.65 - radF * 0.35);
        let densityTons = select(u.shatterSpec.w, 2.5, u.shatterSpec.w <= 0.01);
        let aeroMassFactor = clamp(pow(2.5 / max(densityTons, 0.1), 0.55), 0.28, 2.4);
        let outSpd =
          select(7.5, max(u.simControl.z * 0.55, 10.0), instantMode) * (0.7 + 0.6 * hBond) * aeroMassFactor;
        let swirlSpd = clamp(u.vortexCore.x * 0.3, 8.0, 22.0) * (0.75 + 0.5 * abs(hRand.x)) * aeroMassFactor;
        let liftSpd = clamp(u.vortexCore.y * 0.16, 3.0, 10.0) * (0.65 + 0.7 * abs(hRand.y)) * aeroMassFactor;
        vel = vec3f(
          peelDir.x * outSpd + tangF.x * swirlSpd,
          peelDir.y * outSpd + tangF.y * swirlSpd,
          liftSpd
        );
      }
      angVel = hRand * vec3f(4.8, 4.8, 5.8);
      quat = vec4f(0.0, 0.0, 0.0, 1.0);

      // Shatter detached panel in-place into K sharp GPU shards (hiding the rectangular whole panel) unless disabled or kept as large remnant.
      let reqShards = u32(clamp(u.shatterSpec.x, 0.0, 16.0));
      let keepRatio = clamp(u.shatterSpec.z, 0.0, 1.0);
      let hShatter = hash01(ctx.seed ^ seedBits ^ 0x7f4a7c15u);
      if (reqShards >= 1u && hShatter >= keepRatio) {
        let matSlot = u32(clamp(u.materialPhys.w + 0.5, 0.0, 255.0)) & 0xffu;
        st.s0 = vec4f(0.0, 0.0, 0.0, 3.0);
        st.s1 = vec4f(0.0, 0.0, 0.0, ctx.time);
        st.s2 = vec4f(0.0, 0.0, 0.0, 1.0);
        st.s3 = vec4f(0.0, 0.0, 0.0, 0.0);
        featOut.scale = vec3f(0.0);
        featOut.fractureRequest = reqShards | (matSlot << 8u);
        featOut.translationLocal = mdEnuToWorld(vel, basis);
        featOut.damage = max(u.shatterSpec.y, 0.25);
        featOut.canSleep = select(1u, 0u, keepSentinelAwake);
        return makeStepResult(featOut, st);
      }
    } else {
      // Persist accumulated localized wind fatigue while keeping non-sentinel attached panels reported as inactive
      // so runtime activeCount accurately tracks truly detached airborne glass panels.
      st.s1.w = detachTime;
      featOut.canSleep = select(1u, 0u, keepSentinelAwake);
      return makeStepResult(featOut, st);
    }
  }

  // Integrate airborne rigid body.
  if (phase > 0.5 && phase < 1.5) {
    var pos = p0 + disp;
    let gravity = max(u.simControl.x, 0.0);
    let densityTons = select(u.shatterSpec.w, 2.5, u.shatterSpec.w <= 0.01);
    let aeroMassFactor = clamp(pow(2.5 / max(densityTons, 0.1), 0.55), 0.28, 2.4);
    let matDrag = select(u.streamlineColor.w, 1.0, u.streamlineColor.w <= 0.01);
    let dragScale = clamp(u.simControl.y * matDrag, 0.1, 6.0);
    var acc = vec3f(0.0, 0.0, -gravity);

    if (isTornadoOn) {
      let contact = mdTornadoContact(ctx.time, u);
      let funnelXY = contact.xy;
      let relXY = pos.xy - funnelXY;
      let r = length(relXY);
      let curH = max(0.0, pos.z - basis.groundZ);
      let ceilH = max(u.basisUp.w, 60.0);
      let hNorm = clamp(curH / ceilH, 0.0, 1.35);
      let funnelSpread = clamp(u.vortexShape.z, 0.35, 3.0);
      let baseCoreR = clamp(u.vortexShape.w, 16.0, 140.0);
      let flare = pow(clamp(hNorm, 0.0, 1.15), 1.35);
      let coreR = baseCoreR + flare * 76.0 * funnelSpread;
      let vortexR = max(u.vortexGeom.z, coreR * 2.1 + 115.0 * funnelSpread);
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

        let eyeR = coreR * 0.68;
        let inflowH = 1.0 - smoothstep(0.14, 0.62, hNorm);
        let outflowH = smoothstep(0.3, 0.86, hNorm) * funnelSpread;
        if (r < eyeR) {
          let pushOut = u.vortexCore.z * (0.95 + 0.45 * outflowH) * (1.0 - r / eyeR) * aeroMassFactor;
          acc.x = acc.x + rad.x * pushOut;
          acc.y = acc.y + rad.y * pushOut;
        } else {
          let pullIn = u.vortexCore.z * falloff * (0.14 + 0.76 * inflowH) * clamp((r - eyeR) / max(coreR, 20.0), 0.15, 0.95);
          let flingOut = u.vortexCore.x * 0.24 * falloff * outflowH * (0.55 + 0.65 * abs(hRand.x));
          let radNet = (flingOut - pullIn) * aeroMassFactor;
          acc.x = acc.x + rad.x * radNet;
          acc.y = acc.y + rad.y * radNet;
        }

        var liftTaper = 1.0;
        if (hNorm > 0.66) {
          let uCeil = clamp((hNorm - 0.66) / 0.26, 0.0, 1.0);
          liftTaper = 1.0 - uCeil * uCeil * (3.0 - 2.0 * uCeil);
        }
        let ringBoost = 0.42 + 0.58 * clamp(1.0 - abs(r - coreR) / vortexR, 0.0, 1.0);
        acc.z = acc.z + u.vortexCore.y * falloff * liftTaper * ringBoost * aeroMassFactor;
        if (hNorm > 0.94) {
          acc.z = acc.z - gravity * 0.75 * (hNorm - 0.94) * 4.0;
        }

        let ph = pos * 0.028 + vec3f(ctx.time * 1.85, -ctx.time * 1.45, ctx.time * 1.15) + hRand * 3.14159;
        let turb = vec3f(
          sin(ph.x + cos(ph.y * 1.3)),
          cos(ph.y + sin(ph.z * 1.1)),
          sin(ph.z * 0.9 + cos(ph.x * 1.2)) * 0.65
        );
        acc = acc + turb * (u.vortexCore.w * falloff * aeroMassFactor);
        angVel = angVel + vec3f(turb.y, -turb.x, turb.z) * (1.8 * falloff * aeroMassFactor * dt);
      }
    }

    vel = vel + acc * dt;

    // Implicit quadratic aerodynamic drag (stable under large speeds and prevents supersonic flyers).
    let speed = length(vel);
    let dragFactor = 1.0 / (1.0 + (0.14 * dragScale + 0.015 * dragScale * speed) * dt);
    vel = vel * dragFactor;
    let clampedSpeed = length(vel);
    if (clampedSpeed > 78.0) {
      vel = vel * (78.0 / clampedSpeed);
    }

    pos = pos + vel * dt;

    // Inset structural core cylinder repulsion so flying glass wraps around the tower exterior.
    let coreRad = u.vortexGeom.w;
    let curHeight = pos.z - basis.groundZ;
    if (coreRad > 1.0 && curHeight > 2.0 && curHeight < u.basisUp.w + 55.0) {
      let rTower = length(pos.xy);
      let minR = coreRad + clamp(ctx.worldRadius * 0.35, 0.4, 2.5);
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

    // Ground plane bounce, slide friction, and sleep transition driven by materialPhys.
    let halfH = clamp(ctx.worldRadius * 0.32, 0.25, 2.0);
    let floorZ = basis.groundZ + halfH;
    let onGround = pos.z <= floorZ;
    if (onGround) {
      pos.z = floorZ;
      let matRest = clamp(u.materialPhys.y, 0.0, 0.95);
      let matFric = clamp(u.materialPhys.z, 0.05, 2.0);
      if (vel.z < -2.2) {
        vel.z = -vel.z * matRest;
        let slipKeep = clamp(1.0 - matFric * 0.45, 0.25, 0.96);
        vel.x = vel.x * slipKeep;
        vel.y = vel.y * slipKeep;
        angVel = angVel * 0.72;
      } else {
        vel.z = 0.0;
        let fric = max(0.0, 1.0 - (3.0 + matFric * 5.5) * dt);
        vel.x = vel.x * fric;
        vel.y = vel.y * fric;
        angVel = angVel * max(0.0, 1.0 - (3.5 + matFric * 5.5) * dt);
      }
    }

    // Clamp angular velocity to keep reflections crisp and prevent strobe flicker.
    let angDamp = 1.0 / (1.0 + 0.38 * dragScale * dt);
    angVel = angVel * angDamp;
    let wMag = length(angVel);
    if (wMag > 9.5) {
      angVel = angVel * (9.5 / wMag);
    }
    quat = mzIntegrateQuat(quat, angVel, dt);
    disp = pos - p0;

    if (!isTornadoOn && onGround && length(vel) < 0.45 && length(angVel) < 0.35) {
      sleepTimer = sleepTimer + dt;
      if (sleepTimer >= 0.45) {
        phase = 2.0;
        vel = vec3f(0.0);
        angVel = vec3f(0.0);
      }
    } else {
      sleepTimer = 0.0;
    }
  }

  st.s0 = vec4f(disp, phase);
  st.s1 = vec4f(vel, detachTime);
  st.s2 = quat;
  st.s3 = vec4f(angVel, sleepTimer);

  featOut.translationWorld = mdEnuToWorld(disp, basis);
  let qVecLen = length(quat.xyz);
  if (qVecLen > 1e-5) {
    let axisEnu = quat.xyz / qVecLen;
    featOut.rotationAxisWorld = mdEnuToWorld(axisEnu, basis);
    featOut.rotationAngle = 2.0 * atan2(qVecLen, clamp(quat.w, -1.0, 1.0));
  }
  featOut.canSleep = select(0u, 1u, phase > 1.5);
  return makeStepResult(featOut, st);
}
`;

export interface MassDestructionUniformValues {
  readonly basisEast: readonly [number, number, number, number];
  readonly basisNorth: readonly [number, number, number, number];
  readonly basisUp: readonly [number, number, number, number];
  readonly targetSpec: readonly [number, number, number, number];
  readonly scopeVolume: readonly [number, number, number, number];
  readonly detachSpec: readonly [number, number, number, number];
  readonly vortexCore: readonly [number, number, number, number];
  readonly vortexGeom: readonly [number, number, number, number];
  readonly simControl: readonly [number, number, number, number];
  readonly metaSeed: readonly [number, number, number, number];
  readonly shatterSpec: readonly [number, number, number, number];
  readonly vortexShape: readonly [number, number, number, number];
  readonly streamlineSpec: readonly [number, number, number, number];
  readonly streamlineColor: readonly [number, number, number, number];
  readonly materialPhys: readonly [number, number, number, number];
}

function _materialFilterToCode(filter: NormalizedMassDestructionOptions['target']['materialFilter']): number {
  if (filter === 'glass') {
    return 1;
  }
  if (filter === 'opaque') {
    return 2;
  }
  return 3;
}

/**
 * Build initial GPU uniform values from validated `NormalizedMassDestructionOptions`.
 * Uses Float64 WGS84 `eastNorthUpToFixedFrame` when `originEcef` is provided so height & wind forces
 * operate in exact building-local ENU meters.
 */
export function buildMassDestructionUniforms(
  options: NormalizedMassDestructionOptions,
  windEnabled = true,
  materialPhys: readonly [number, number, number, number] = [1.0, 0.34, 0.45, 0],
  materialAero: readonly [number, number] = [2.5, 1.0]
): MassDestructionUniformValues {
  let east: [number, number, number] = [1, 0, 0];
  let north: [number, number, number] = [0, 1, 0];
  let up: [number, number, number] = [0, 0, 1];
  let hasBasis = 0;

  if (options.originEcef !== undefined) {
    const e = new Cartesian3();
    const n = new Cartesian3();
    const u = new Cartesian3();
    extractOrthonormalEnuBasis(options.originEcef, e, n, u);
    east = [e.x, e.y, e.z];
    north = [n.x, n.y, n.z];
    up = [u.x, u.y, u.z];
    hasBasis = 1;
  }

  const windMode = !windEnabled ? 0 : options.effect === 'blast' ? 2 : 1;
  const scopeRadius = options.target.scope === 'volume' ? options.target.volumeRadius : 0;
  const resolvedSpeedMin =
    options.streamlines.speedMin > 0
      ? options.streamlines.speedMin
      : Math.round(options.physics.windSpeed * 0.34);
  const resolvedSpeedMax =
    options.streamlines.speedMax > 0
      ? Math.max(options.streamlines.speedMax, resolvedSpeedMin + 8)
      : Math.max(options.physics.windSpeed, resolvedSpeedMin + 8);

  return {
    basisEast: [east[0], east[1], east[2], hasBasis],
    basisNorth: [north[0], north[1], north[2], options.physics.groundHeight],
    basisUp: [up[0], up[1], up[2], options.physics.roofCeiling],
    targetSpec: [
      _materialFilterToCode(options.target.materialFilter),
      options.target.detachRatio,
      options.target.heightRange[0],
      options.target.heightRange[1],
    ],
    scopeVolume: [
      options.target.volumeCenter[0],
      options.target.volumeCenter[1],
      options.target.volumeCenter[2],
      scopeRadius,
    ],
    detachSpec: [
      options.detachment.mode === 'instant' ? 1 : 0,
      options.detachment.windThreshold,
      options.detachment.sweepSpeed,
      options.detachment.detachJitter,
    ],
    vortexCore: [
      options.physics.swirlStrength,
      options.physics.upwardLift,
      options.physics.inwardPull,
      options.physics.turbulence,
    ],
    vortexGeom: [
      options.physics.orbitRadius,
      options.physics.orbitSpeed,
      options.physics.vortexRadius,
      options.physics.buildingCoreRadius,
    ],
    simControl: [
      Number((EARTH_GRAVITY * options.physics.gravityScale).toFixed(3)),
      options.physics.aeroDragScale,
      options.physics.blastImpulse,
      windMode,
    ],
    metaSeed: [
      options.detachment.seed & 0xffffff,
      0,
      options.detachment.stripRadius,
      options.detachment.stripBandHeight,
    ],
    shatterSpec: [
      options.shatter.gpuShardsPerPanel,
      options.shatter.shatterBurstScale,
      options.shatter.keepIntactPanelRatio,
      materialAero[0],
    ],
    vortexShape: [
      options.physics.centerOffset[0],
      options.physics.centerOffset[1],
      options.physics.funnelSpread,
      options.physics.coreRadius,
    ],
    streamlineSpec: [
      options.streamlines.enabled ? options.streamlines.count : 0,
      options.streamlines.width,
      options.streamlines.opacity,
      options.streamlines.swirlTurns,
    ],
    streamlineColor: [resolvedSpeedMin, resolvedSpeedMax, options.physics.windSpeed, materialAero[1]],
    materialPhys: [materialPhys[0], materialPhys[1], materialPhys[2], materialPhys[3]],
  };
}

/** Merge a runtime patch into an existing `MassDestructionUniformValues` snapshot without shader recompilation. */
export function patchMassDestructionUniforms(
  current: MassDestructionUniformValues,
  effect: NormalizedMassDestructionOptions['effect'],
  patch: MassDestructionRuntimePatch,
  streamlineFallbackCount = 280
): MassDestructionUniformValues {
  const nextTargetSpec: [number, number, number, number] = [
    current.targetSpec[0],
    patch.detachRatio ?? current.targetSpec[1],
    current.targetSpec[2],
    current.targetSpec[3],
  ];
  const nextDetachSpec: [number, number, number, number] = [
    patch.detachmentMode === undefined ? current.detachSpec[0] : patch.detachmentMode === 'instant' ? 1 : 0,
    patch.windThreshold ?? current.detachSpec[1],
    patch.sweepSpeed ?? current.detachSpec[2],
    current.detachSpec[3],
  ];
  const nextVortexCore: [number, number, number, number] = [
    patch.swirlStrength ?? current.vortexCore[0],
    patch.upwardLift ?? current.vortexCore[1],
    patch.inwardPull ?? current.vortexCore[2],
    patch.turbulence ?? current.vortexCore[3],
  ];
  const nextVortexGeom: [number, number, number, number] = [
    patch.orbitRadius ?? current.vortexGeom[0],
    patch.orbitSpeed ?? current.vortexGeom[1],
    patch.vortexRadius ?? current.vortexGeom[2],
    current.vortexGeom[3],
  ];
  const nextWindMode =
    patch.windEnabled === undefined
      ? current.simControl[3]
      : patch.windEnabled
        ? effect === 'blast'
          ? 2
          : 1
        : 0;
  const nextSimControl: [number, number, number, number] = [
    patch.gravityScale === undefined
      ? current.simControl[0]
      : Number((EARTH_GRAVITY * patch.gravityScale).toFixed(3)),
    patch.aeroDragScale ?? current.simControl[1],
    current.simControl[2],
    nextWindMode,
  ];
  const nextShatterSpec: [number, number, number, number] = [
    patch.gpuShardsPerPanel ?? current.shatterSpec[0],
    patch.shatterBurstScale ?? current.shatterSpec[1],
    patch.keepIntactPanelRatio ?? current.shatterSpec[2],
    patch.materialDensityTons ?? current.shatterSpec[3],
  ];
  const nextVortexShape: [number, number, number, number] = [
    patch.centerOffset ? patch.centerOffset[0] : current.vortexShape[0],
    patch.centerOffset ? patch.centerOffset[1] : current.vortexShape[1],
    patch.funnelSpread ?? current.vortexShape[2],
    patch.coreRadius ?? current.vortexShape[3],
  ];
  let nextStreamCount = current.streamlineSpec[0];
  if (patch.streamlineEnabled === false) {
    nextStreamCount = 0;
  } else if (patch.streamlineCount !== undefined) {
    nextStreamCount = patch.streamlineCount;
  } else if (patch.streamlineEnabled === true && nextStreamCount <= 0) {
    nextStreamCount = streamlineFallbackCount;
  }
  const nextStreamlineSpec: [number, number, number, number] = [
    nextStreamCount,
    patch.streamlineWidth ?? current.streamlineSpec[1],
    patch.streamlineOpacity ?? current.streamlineSpec[2],
    patch.streamlineSwirlTurns ?? current.streamlineSpec[3],
  ];
  const nextWindSpeed = patch.windSpeed ?? current.streamlineColor[2];
  const nextSpeedMin =
    patch.streamlineSpeedMin !== undefined
      ? patch.streamlineSpeedMin > 0
        ? patch.streamlineSpeedMin
        : Math.round(nextWindSpeed * 0.34)
      : current.streamlineColor[0];
  const nextSpeedMaxRaw =
    patch.streamlineSpeedMax !== undefined
      ? patch.streamlineSpeedMax > 0
        ? patch.streamlineSpeedMax
        : nextWindSpeed
      : patch.windSpeed !== undefined
        ? nextWindSpeed
        : current.streamlineColor[1];
  const nextStreamlineColor: [number, number, number, number] = [
    nextSpeedMin,
    Math.max(nextSpeedMaxRaw, nextSpeedMin + 8),
    nextWindSpeed,
    patch.materialDragScale ?? current.streamlineColor[3],
  ];
  const nextMaterialPhys: [number, number, number, number] = [
    patch.materialBondFactor ?? current.materialPhys[0],
    patch.materialRestitution ?? current.materialPhys[1],
    patch.materialFriction ?? current.materialPhys[2],
    patch.materialSlot ?? current.materialPhys[3],
  ];
  return {
    ...current,
    targetSpec: nextTargetSpec,
    detachSpec: nextDetachSpec,
    vortexCore: nextVortexCore,
    vortexGeom: nextVortexGeom,
    simControl: nextSimControl,
    shatterSpec: nextShatterSpec,
    vortexShape: nextVortexShape,
    streamlineSpec: nextStreamlineSpec,
    streamlineColor: nextStreamlineColor,
    materialPhys: nextMaterialPhys,
  };
}
