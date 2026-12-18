// MapZeta WindStreamlinePass — RK2 Compute Advection (appended after frozen `sceneWindSample.wgsl`).
// Independent @group(1) consumer: 2 storage buffers in @group(0), 0 storage buffers in @group(1).
// Respawns cleanly (filling full trail history to prevent cross-domain streak artifacts) on solid hit, exit, or age expiry.

struct StreamlineSimParams {
  // 0x00: x=streamlineCount, y=trailSegments (24), z=frameSerial, w=flags (bit0=forceRespawnAll)
  counts: vec4u,
  // 0x10: x=dtSeconds, y=maxAgeSeconds, z=spawnHeightMinM, w=spawnHeightMaxM
  timing: vec4f,
  // 0x20: xyz=spawnBoxMinEnu (m), w=groundOffsetM
  spawnMinGround: vec4f,
  // 0x30: xyz=spawnBoxExtentEnu (m), w=speedStepScale
  spawnExtentScale: vec4f,
}

struct StreamlineHead {
  // xyz = current ENU position (m), w = ageSeconds
  posAge: vec4f,
  // x = current write ring index [0..trailSegments-1], y = seed, z = alive (0/1), w = activeSegments
  state: vec4u,
}

@group(0) @binding(0) var<uniform> simP: StreamlineSimParams;
@group(0) @binding(1) var<storage, read_write> heads: array<StreamlineHead>;
@group(0) @binding(2) var<storage, read_write> trails: array<vec4f>;

fn hashU32(xIn: u32) -> u32 {
  var x = xIn;
  x = ((x >> 16u) ^ x) * 0x45d9f3bu;
  x = ((x >> 16u) ^ x) * 0x45d9f3bu;
  return (x >> 16u) ^ x;
}

fn rand01(seed: u32) -> f32 {
  return f32(hashU32(seed) & 0x00ffffffu) / 16777216.0;
}

fn sampleWindEnuAt(posEnu: vec3f) -> vec4f {
  let relEcef =
    mzWind.east.xyz * posEnu.x +
    mzWind.north.xyz * posEnu.y +
    mzWind.up.xyz * posEnu.z;
  let s = mzSampleSceneWind(WindPosition(relEcef));
  let vEnu = vec3f(
    dot(s.velocityEcefMps, mzWind.east.xyz),
    dot(s.velocityEcefMps, mzWind.north.xyz),
    dot(s.velocityEcefMps, mzWind.up.xyz)
  );
  return vec4f(vEnu, s.fluidWeight);
}

fn spawnPosition(id: u32, salt: u32) -> vec3f {
  let s0 = id * 1664525u + salt * 1013904223u + 73u;
  let rx = rand01(s0);
  let ry = rand01(s0 + 17u);
  let rz = rand01(s0 + 53u);
  let basePos = simP.spawnMinGround.xyz + vec3f(rx, ry, rz) * simP.spawnExtentScale.xyz;
  let zClamped = clamp(basePos.z, simP.spawnMinGround.w + simP.timing.z, simP.spawnMinGround.w + simP.timing.w);
  return vec3f(basePos.x, basePos.y, zClamped);
}

@compute @workgroup_size(64, 1, 1)
fn stepStreamlines(@builtin(global_invocation_id) gid: vec3u) {
  let id = gid.x;
  if (id >= simP.counts.x) {
    return;
  }
  let segCount = simP.counts.y;
  let baseTrail = id * segCount;
  var h = heads[id];
  let forceRespawn = (simP.counts.w & 1u) != 0u || h.state.z == 0u;

  var pos = h.posAge.xyz;
  var age = h.posAge.w;
  var writeIdx = h.state.x;
  var seed = h.state.y;
  var activeSegs = h.state.w;

  let bMin = simP.spawnMinGround.xyz;
  let bMax = bMin + simP.spawnExtentScale.xyz;
  let outOfBounds = any(pos < bMin) || any(pos > bMax);
  var needRespawn = forceRespawn || outOfBounds || age >= simP.timing.y;

  var speedMps = 0.0;
  if (!needRespawn) {
    let w0 = sampleWindEnuAt(pos);
    if (w0.w < 0.5) {
      needRespawn = true;
    } else {
      let dt = simP.timing.x * simP.spawnExtentScale.w;
      let midPos = pos + 0.5 * dt * w0.xyz;
      let wMid = sampleWindEnuAt(midPos);
      if (wMid.w < 0.5) {
        needRespawn = true;
      } else {
        let nextPos = pos + dt * wMid.xyz;
        let wNext = sampleWindEnuAt(nextPos);
        if (wNext.w < 0.5 || any(nextPos < bMin) || any(nextPos > bMax)) {
          needRespawn = true;
        } else {
          pos = nextPos;
          age += simP.timing.x;
          speedMps = length(wNext.xyz);
          let advanceNode = (simP.counts.w & 2u) != 0u || activeSegs < 2u;
          if (advanceNode) {
            writeIdx = (writeIdx + 1u) % segCount;
            activeSegs = min(segCount, activeSegs + 1u);
          }
          trails[baseTrail + writeIdx] = vec4f(pos, speedMps);
        }
      }
    }
  }

  if (needRespawn) {
    seed += 1u;
    var candidate = spawnPosition(id, seed + simP.counts.z);
    var wCand = sampleWindEnuAt(candidate);
    // Up to 3 quick retries if spawned inside a solid building prism
    for (var attempt: u32 = 1u; attempt <= 3u; attempt++) {
      if (wCand.w >= 0.5) {
        break;
      }
      candidate = spawnPosition(id, seed + simP.counts.z + attempt * 977u);
      wCand = sampleWindEnuAt(candidate);
    }
    pos = candidate;
    age = rand01(id * 31u + seed) * (simP.timing.y * 0.35);
    speedMps = select(0.0, length(wCand.xyz), wCand.w >= 0.5);
    writeIdx = 0u;
    activeSegs = 1u;
    let initRec = vec4f(pos, speedMps);
    for (var k: u32 = 0u; k < segCount; k++) {
      trails[baseTrail + k] = initRec;
    }
  }

  h.posAge = vec4f(pos, age);
  h.state = vec4u(writeIdx, seed, 1u, activeSegs);
  heads[id] = h;
}
