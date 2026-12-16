import type { RbMutableVec3, RbVec3 } from '../protocol/RigidBodyProtocol.js';
import type { NormalizedPhysicsFieldDesc, PhysicsFieldFalloff } from './FieldTypes.js';

/**
 * Evaluate a normalized radial falloff weight in [0, 1] for normalized distance `u = r / radius`.
 * Returns 0 when `u >= 1`.
 */
export function computeFieldFalloff(u: number, falloff: PhysicsFieldFalloff): number {
  if (u >= 1) {
    return 0;
  }
  if (u <= 0) {
    return 1;
  }
  switch (falloff) {
    case 'none':
      return 1;
    case 'linear':
      return 1 - u;
    case 'quadratic': {
      const k = 1 - u;
      return k * k;
    }
    case 'smoothstep': {
      const k = 1 - u;
      return k * k * (3 - 2 * k);
    }
  }
}

/**
 * Evaluate one physics field acting on a rigid body at simulation position `pos` (ENU meters)
 * with effective mass `mass` (kg). Writes linear (N for continuous fields, N·s for `oneShot`)
 * and angular torque/impulse directly into caller-owned mutable tuples without allocating.
 *
 * Returns `true` if the body is inside the field's influence volume and receives a non-zero action.
 */
export function evaluateFieldOnBody(
  field: NormalizedPhysicsFieldDesc,
  slot: number,
  pos: RbVec3,
  mass: number,
  simTimeSeconds: number,
  outLinear: RbMutableVec3,
  outAngular: RbMutableVec3
): boolean {
  const dx = pos[0] - field.center[0];
  const dy = pos[1] - field.center[1];
  const dz = pos[2] - field.center[2];
  // Scale forces by each rigid body's true mass so heavy facade panels are lifted equally by
  // wind/vortex fields and tiny glass crumbs never receive artificially amplified rocket impulses.
  const effectiveMass = Math.max(0.01, Number.isFinite(mass) ? mass : 1.0);

  if (field.kind === 'radialBlast') {
    const distSq = dx * dx + dy * dy + dz * dz;
    const rMax = field.radius;
    if (distSq >= rMax * rMax) {
      return false;
    }
    const dist = Math.sqrt(distSq);
    const weight = computeFieldFalloff(dist / rMax, field.falloff);
    if (weight <= 1e-5) {
      return false;
    }
    let nx: number;
    let ny: number;
    let nz: number;
    if (dist > 1e-4) {
      const inv = 1 / dist;
      nx = dx * inv;
      ny = dy * inv;
      nz = dz * inv;
    } else {
      const angle = (slot * 2.3999632) % (Math.PI * 2);
      nx = Math.cos(angle);
      ny = Math.sin(angle);
      nz = 0.5;
    }

    const radialDeltaV = Math.min(26, field.strength * weight);
    const scale = effectiveMass * radialDeltaV;
    // Keep vertical blast lift realistic so high-altitude facade blasts spall outward and fall
    // instead of launching debris higher than a 528m skyscraper.
    const liftDeltaV =
      field.upwardLift !== 0
        ? Math.min(12, field.upwardLift * weight)
        : Math.min(6, Math.abs(radialDeltaV) * 0.25);
    const liftBias = effectiveMass * liftDeltaV;
    outLinear[0] = nx * scale;
    outLinear[1] = ny * scale;
    outLinear[2] = nz * scale + liftBias;

    const angMag = Math.abs(scale) * field.angularStrength * 0.25;
    const phase = slot * 1.7320508;
    outAngular[0] = Math.sin(phase) * angMag;
    outAngular[1] = Math.cos(phase * 1.3) * angMag;
    outAngular[2] = Math.sin(phase * 0.7 + 1.1) * angMag;
    return true;
  }

  if (field.kind === 'vortex') {
    const ax = field.axis[0];
    const ay = field.axis[1];
    const az = field.axis[2];
    // Decompose relative vector into axial height `h` and radial vector `rad`.
    const h = dx * ax + dy * ay + dz * az;
    if (h < -15 || h > field.height) {
      return false;
    }
    const rx = dx - ax * h;
    const ry = dy - ay * h;
    const rz = dz - az * h;
    const r = Math.hypot(rx, ry, rz);
    if (r >= field.radius) {
      return false;
    }

    // Broad horizontal suction envelope so outer curtain-wall glass around the funnel perimeter
    // is reliably captured and pulled into the swirling vortex, while an upper ceiling taper
    // prevents shards from shooting above the skyscraper roof.
    const hRatio = Math.max(0, h / Math.max(1, field.height));
    const horizontalEnvelope = Math.sqrt(computeFieldFalloff(r / field.radius, field.falloff));
    const swirlHeightWeight = hRatio > 0.88 ? Math.max(0.15, (1 - hRatio) / 0.12) : 1;
    const radialWeight = horizontalEnvelope * swirlHeightWeight;
    if (radialWeight <= 1e-5) {
      return false;
    }

    // Rankine vortex core profile: linear ramp inside eye core, strong broad swirl outside.
    const coreRadius = Math.max(1.0, field.radius * 0.18);
    const coreScale = r < coreRadius ? Math.max(0.35, r / coreRadius) : 1;

    let radNx = 0;
    let radNy = 0;
    let radNz = 0;
    if (r > 1e-4) {
      const invR = 1 / r;
      radNx = rx * invR;
      radNy = ry * invR;
      radNz = rz * invR;
    } else {
      const angle = (slot * 2.3999632 + simTimeSeconds) % (Math.PI * 2);
      radNx = Math.cos(angle);
      radNy = Math.sin(angle);
      radNz = 0;
    }

    // Tangential swirl direction = axis x radialUnit.
    const tx = ay * radNz - az * radNy;
    const ty = az * radNx - ax * radNz;
    const tz = ax * radNy - ay * radNx;

    const swirlAcc = field.strength * radialWeight * coreScale;
    // Inward suction pulls outer shards toward the eye ring while gently preventing collapse to r=0.
    const pullFactor = r > coreRadius * 0.65 ? 1 : -0.35;
    const inwardAcc = field.inwardPull * radialWeight * pullFactor;
    // Upper funnel ceiling: full updraft up to 72% height, smooth taper to 0 at 90%, gentle downdraft above.
    const liftCeiling = hRatio <= 0.72 ? 1.0 : hRatio < 0.9 ? (0.9 - hRatio) / 0.18 : -0.35;
    const liftAcc = field.upwardLift * horizontalEnvelope * liftCeiling;

    // Deterministic curl-like turbulence breaks uniform rigid ring synchronization.
    let turbX = 0;
    let turbY = 0;
    let turbZ = 0;
    if (field.turbulence > 0) {
      const tPhase = simTimeSeconds * 2.4 + slot * 0.6180339;
      turbX = Math.sin(pos[1] * 0.13 + tPhase) * field.turbulence * radialWeight;
      turbY = Math.cos(pos[2] * 0.11 - tPhase * 1.1) * field.turbulence * radialWeight;
      turbZ = Math.sin(pos[0] * 0.15 + tPhase * 0.8) * field.turbulence * 0.6 * radialWeight;
    }

    outLinear[0] = effectiveMass * (tx * swirlAcc - radNx * inwardAcc + ax * liftAcc + turbX);
    outLinear[1] = effectiveMass * (ty * swirlAcc - radNy * inwardAcc + ay * liftAcc + turbY);
    outLinear[2] = effectiveMass * (tz * swirlAcc - radNz * inwardAcc + az * liftAcc + turbZ);

    const angScale = effectiveMass * Math.abs(swirlAcc) * field.angularStrength * 0.08;
    const aPhase = simTimeSeconds * 3.1 + slot * 1.4142135;
    outAngular[0] = Math.cos(aPhase) * angScale;
    outAngular[1] = Math.sin(aPhase * 1.2) * angScale;
    outAngular[2] = (az * 0.6 + Math.sin(aPhase * 0.7) * 0.4) * angScale;
    return true;
  }

  if (field.kind === 'wind') {
    const dist = Math.hypot(dx, dy, dz);
    if (dist >= field.radius) {
      return false;
    }
    const weight = computeFieldFalloff(dist / field.radius, field.falloff);
    if (weight <= 1e-5) {
      return false;
    }
    const ax = field.axis[0];
    const ay = field.axis[1];
    const az = field.axis[2];
    const gust = 1 + 0.25 * Math.sin(simTimeSeconds * 2.1 + (pos[0] * ax + pos[1] * ay + pos[2] * az) * 0.06);
    const windAcc = field.strength * weight * gust;

    let turbX = 0;
    let turbY = 0;
    let turbZ = 0;
    if (field.turbulence > 0) {
      const p = simTimeSeconds * 2.7 + slot * 0.91;
      turbX = Math.sin(p) * field.turbulence * weight;
      turbY = Math.cos(p * 1.17) * field.turbulence * weight;
      turbZ = Math.sin(p * 0.73) * field.turbulence * 0.5 * weight;
    }

    outLinear[0] = effectiveMass * (ax * windAcc + turbX);
    outLinear[1] = effectiveMass * (ay * windAcc + turbY);
    outLinear[2] = effectiveMass * (az * windAcc + field.upwardLift * weight + turbZ);

    const angScale = effectiveMass * Math.abs(windAcc) * field.angularStrength * 0.06;
    outAngular[0] = Math.sin(slot * 1.3 + simTimeSeconds * 2) * angScale;
    outAngular[1] = Math.cos(slot * 1.7 - simTimeSeconds * 1.8) * angScale;
    outAngular[2] = Math.sin(slot * 0.9 + simTimeSeconds) * angScale;
    return true;
  }

  // gravityWell: smooth inward attraction toward center with soft core radius.
  const distSq = dx * dx + dy * dy + dz * dz;
  if (distSq >= field.radius * field.radius) {
    return false;
  }
  const dist = Math.sqrt(distSq);
  const weight = computeFieldFalloff(dist / field.radius, field.falloff);
  if (weight <= 1e-5) {
    return false;
  }
  const safeDist = Math.max(1.5, dist);
  const pull = (-effectiveMass * field.strength * weight) / safeDist;
  outLinear[0] = dx * pull;
  outLinear[1] = dy * pull;
  outLinear[2] = dz * pull;
  outAngular[0] = 0;
  outAngular[1] = 0;
  outAngular[2] = 0;
  return true;
}
