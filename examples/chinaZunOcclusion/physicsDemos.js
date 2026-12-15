/**
 * S3 Stateful GPU FeatureTransformProgram presets for China Zun (and any MZTT/glTF building):
 * 1. Shell Impact (multi-shot ballistic crater + gravity + ground bounce + auto-sleep to 0 GPU cost)
 * 2. Moving Glass Tornado (filters strictly by ctx.materialClass == FEATURE_MATERIAL_TRANSLUCENT)
 */

export const SHELL_IMPACT_WGSL = `
let dt = ctx.deltaTime;
var disp = state.s0.xyz;
var phase = state.s0.w;
var vel = state.s1.xyz;
var seenSeq = state.s1.w;
var rotAxis = state.s2.xyz;
var rotAngle = state.s2.w;

let curWorldPos = ctx.worldPos + disp;
let seqF = f32(u.blastSeq);
if (u.blastSeq > 0u && seenSeq < seqF - 0.5) {
  seenSeq = seqF;
  let dist = length(curWorldPos);
  if (dist < u.blastRadius) {
    let falloff = clamp(1.0 - dist / max(u.blastRadius, 1.0), 0.0, 1.0);
    let rnd = hashVec3Signed(ctx.seed ^ (u.blastSeq * 1664525u));
    let radial = select(
      normalize(curWorldPos),
      normalize(rnd + vec3f(0.01, 0.02, 0.03)),
      dist < 0.25
    );
    let impulseDir = normalize(radial + ctx.worldUp * (0.45 + 0.35 * falloff) + rnd * 0.28);
    vel = vel + impulseDir * (u.blastSpeed * (0.35 + 0.95 * falloff * falloff));
    let rawAxis = cross(ctx.worldUp, impulseDir) + rnd * 0.6;
    rotAxis = select(vec3f(0.0, 0.0, 1.0), normalize(rawAxis), length(rawAxis) > 1e-4);
    phase = 1.0;
  }
}

if (phase > 0.5 && phase < 1.5) {
  vel = vel - ctx.worldUp * (u.gravity * dt);
  vel = vel * max(0.0, 1.0 - 0.14 * dt);
  disp = disp + vel * dt;
  let speed = length(vel);
  rotAngle = rotAngle + clamp(speed * 0.09, 0.0, 6.0) * dt;

  let nextWorldPos = ctx.worldPos + disp;
  let heightAboveGround = dot(nextWorldPos, ctx.worldUp) - u.groundOffset;
  if (heightAboveGround < 0.0) {
    disp = disp - ctx.worldUp * heightAboveGround;
    let vn = dot(vel, ctx.worldUp);
    if (vn < 0.0) {
      let vTan = vel - ctx.worldUp * vn;
      vel = vTan * 0.52 - ctx.worldUp * (vn * u.restitution);
    }
    if (length(vel) < 1.35) {
      vel = vec3f(0.0);
      phase = 2.0;
    }
  }
}

state.s0 = vec4f(disp, phase);
state.s1 = vec4f(vel, seenSeq);
state.s2 = vec4f(rotAxis, rotAngle);

out.translationWorld = disp;
out.rotationAxisWorld = select(vec3f(0.0, 0.0, 1.0), rotAxis, length(rotAxis) > 1e-4);
out.rotationAngle = rotAngle;
out.canSleep = select(0u, 1u, phase < 0.5 || phase > 1.5);
`;

export const GLASS_TORNADO_WGSL = `
if (ctx.materialClass != FEATURE_MATERIAL_TRANSLUCENT) {
  out.canSleep = 1u;
  return FeatureStepResult(out, state);
}

let dt = ctx.deltaTime;
var disp = state.s0.xyz;
var phase = state.s0.w;
var vel = state.s1.xyz;
var spinRate = state.s1.w;
var rotAxis = state.s2.xyz;
var rotAngle = state.s2.w;

let curWorldPos = ctx.worldPos + disp;
let alt = dot(curWorldPos, ctx.worldUp) - u.groundOffset;
let horiz = curWorldPos - ctx.worldUp * dot(curWorldPos, ctx.worldUp);
let r = length(horiz);
let rnd = hashVec3Signed(ctx.seed);

if (u.windStrength > 0.01) {
  let coneR = u.funnelRadius * (0.72 + 0.55 * clamp(alt / 320.0, 0.0, 1.4));
  if (r < coneR * 1.45) {
    if (phase < 0.5 || phase > 1.5) {
      phase = 1.0;
      let rawAx = rnd + vec3f(0.1, 0.2, 0.3);
      rotAxis = normalize(rawAx);
      spinRate = 2.2 + 3.8 * hash01(ctx.seed ^ 0x51f15eu);
    }
    let radialDir = select(normalize(horiz), normalize(vec3f(rnd.x, rnd.y, 0.01)), r < 0.5);
    let tangRaw = cross(ctx.worldUp, radialDir);
    let tang = select(vec3f(1.0, 0.0, 0.0), normalize(tangRaw), length(tangRaw) > 1e-4);
    let desiredR = max(18.0, coneR * (0.28 + 0.52 * hash01(ctx.seed ^ 0x91e10du)));
    let radialPull = (desiredR - r) * 0.95;
    let heightBias = clamp((u.maxHeight - alt) / max(u.maxHeight, 20.0), -0.35, 1.0);
    let accel =
      tang * (u.swirlSpeed * u.windStrength) +
      radialDir * (radialPull * u.windStrength) +
      ctx.worldUp * (u.liftSpeed * u.windStrength * heightBias - 3.5);
    vel = vel + accel * dt;
    let maxSpd = max(12.0, u.swirlSpeed * 1.35 * u.windStrength);
    let curSpd = length(vel);
    if (curSpd > maxSpd) {
      vel = vel * (maxSpd / curSpd);
    }
    vel = vel * max(0.0, 1.0 - 0.65 * dt);
    disp = disp + vel * dt;
    rotAngle = rotAngle + spinRate * dt;
  } else if (phase > 0.5 && phase < 1.5) {
    vel = vel - ctx.worldUp * (14.0 * dt);
    vel = vel * max(0.0, 1.0 - 0.25 * dt);
    disp = disp + vel * dt;
    rotAngle = rotAngle + spinRate * 0.5 * dt;
  }
} else if (phase > 0.5 && phase < 1.5) {
  vel = vel - ctx.worldUp * (18.0 * dt);
  vel = vel * max(0.0, 1.0 - 0.18 * dt);
  disp = disp + vel * dt;
  rotAngle = rotAngle + clamp(length(vel) * 0.08, 0.0, 5.0) * dt;
}

if (phase > 0.5 && phase < 1.5) {
  let nextWorldPos = ctx.worldPos + disp;
  let nextAlt = dot(nextWorldPos, ctx.worldUp) - u.groundOffset;
  if (nextAlt < 0.0) {
    disp = disp - ctx.worldUp * nextAlt;
    let vn = dot(vel, ctx.worldUp);
    if (vn < 0.0) {
      let vTan = vel - ctx.worldUp * vn;
      vel = vTan * 0.45 - ctx.worldUp * (vn * 0.18);
    }
    if (u.windStrength <= 0.01 && length(vel) < 1.4) {
      vel = vec3f(0.0);
      phase = 2.0;
    }
  }
}

state.s0 = vec4f(disp, phase);
state.s1 = vec4f(vel, spinRate);
state.s2 = vec4f(rotAxis, rotAngle);

out.translationWorld = disp;
out.rotationAxisWorld = select(vec3f(0.0, 0.0, 1.0), rotAxis, length(rotAxis) > 1e-4);
out.rotationAngle = rotAngle;
out.canSleep = select(0u, 1u, phase < 0.5 || phase > 1.5);
`;

export function createShellImpactProgramOptions({
  originEcef,
  groundOffset,
  blastSeq = 1,
  blastRadius = 75,
  blastSpeed = 48,
  gravity = 16,
  restitution = 0.24,
} = {}) {
  return {
    id: 'chinaZun_shellImpact_s3',
    mode: 'stateful',
    stateVec4s: 3,
    fixedStepSeconds: 1 / 60,
    maxSubSteps: 4,
    maxDeltaSeconds: 0.05,
    autoSleep: true,
    wakeOnUniformChange: true,
    boundsPolicy: { mode: 'bounded', maxDisplacementMeters: 280 },
    originEcef,
    uniforms: {
      blastSeq: 'u32',
      blastRadius: 'f32',
      blastSpeed: 'f32',
      gravity: 'f32',
      groundOffset: 'f32',
      restitution: 'f32',
    },
    initialUniforms: {
      blastSeq,
      blastRadius,
      blastSpeed,
      gravity,
      groundOffset,
      restitution,
    },
    wgsl: SHELL_IMPACT_WGSL,
  };
}

export function createGlassTornadoProgramOptions({
  originEcef,
  groundOffset,
  windStrength = 1.0,
  funnelRadius = 150,
  swirlSpeed = 58,
  liftSpeed = 28,
  maxHeight = 460,
} = {}) {
  return {
    id: 'chinaZun_glassTornado_s3',
    mode: 'stateful',
    stateVec4s: 3,
    fixedStepSeconds: 1 / 60,
    maxSubSteps: 4,
    maxDeltaSeconds: 0.05,
    autoSleep: true,
    wakeOnUniformChange: true,
    boundsPolicy: 'unbounded',
    originEcef,
    uniforms: {
      windStrength: 'f32',
      funnelRadius: 'f32',
      swirlSpeed: 'f32',
      liftSpeed: 'f32',
      maxHeight: 'f32',
      groundOffset: 'f32',
    },
    initialUniforms: {
      windStrength,
      funnelRadius,
      swirlSpeed,
      liftSpeed,
      maxHeight,
      groundOffset,
    },
    wgsl: GLASS_TORNADO_WGSL,
  };
}
