// Stateful GPU rigid-body fracture physics with single-binding State A/B ping-pong,
// 16B atomic sleep header, ENU ground-plane collision + friction, and dual-slot 3x4 affine matrices.

struct FractureSimParams {
  // x: fixedDt, y: gravity, z: linearDamping, w: angularDamping
  stepCfg: vec4f,
  // x: pieceCount, y: maxPieces, z: srcSlot (0 or 1), w: dstSlot (0 or 1)
  layoutInfo: vec4u,
  // x: matCurrSlot (0 or 1), y: matPrevSlot (0 or 1), z: simTick, w: flags (bit0=repairOnly, bit1=firstFramePrevSame, bits8..15=subSteps)
  frameInfo: vec4u,
  // x: sleepLinearSpeed, y: sleepAngularSpeed, z: sleepDelaySeconds, w: wakeRevision
  sleepCfg: vec4f,
}

struct FracturePieceInit {
  // xyz: parent-local rest centroid, w: mass
  centroidMass: vec4f,
  // xyz: half extents, w: collision radius
  extentsRad: vec4f,
  // xyz: local ENU up direction (unit), w: local ground plane offset dot(groundPt, up)
  upGround: vec4f,
  // x: restitution, y: friction, z: gravityScale, w: bitcast<f32>(aliveFlags: bit0=alive, bit1=glass)
  materialCfg: vec4f,
}

struct FractureStateBuffer {
  activeCount: atomic<u32>,
  wakeRevision: u32,
  simTick: u32,
  statusFlags: u32,
  // Dual ping-pong slots: slot s starts at s * maxPieces * 4 vec4f words.
  // Per piece (4 vec4f):
  //   [0]: pos.xyz (in parent local frame), sleepTimer
  //   [1]: vel.xyz, physState (0=dead, 1=awake, 2=sleeping)
  //   [2]: quat.xyzw (unit orientation quaternion)
  //   [3]: angVel.xyz, pad
  slots: array<vec4f>,
}

@group(0) @binding(0) var<uniform> simParams: FractureSimParams;
@group(0) @binding(1) var<storage, read> pieceInit: array<FracturePieceInit>;
@group(0) @binding(2) var<storage, read_write> stateBuf: FractureStateBuffer;
// Dual-slot 3x4 affine rigid matrices: slot s starts at s * maxPieces * 3 vec4f words.
// Rows encode M * (p_local_rel_centroid) = R * p_local_rel_centroid + pos.
@group(0) @binding(3) var<storage, read_write> pieceMats: array<vec4f>;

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
  let subSteps = max(1u, (simParams.frameInfo.w >> 8u) & 0xffu);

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

    if (!alive || physState < 0.5) {
      physState = 0.0;
      if (srcSlot != dstSlot) {
        stateBuf.slots[dstBase] = vec4f(pos, sleepTimer);
        stateBuf.slots[dstBase + 1u] = vec4f(0.0, 0.0, 0.0, 0.0);
        stateBuf.slots[dstBase + 2u] = quat;
        stateBuf.slots[dstBase + 3u] = vec4f(0.0, 0.0, 0.0, 0.0);
      }
    } else if (repairOnly || physState >= 1.5) {
      // Sleeping piece or matrix-repair pass: keep pose untouched and align prev=curr.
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
      // Active rigid-body integration across subSteps within a single compute dispatch.
      let dt = simParams.stepCfg.x;
      let grav = simParams.stepCfg.y * pieceInfo.materialCfg.z;
      let linDamp = max(0.0, 1.0 - simParams.stepCfg.z * dt);
      let angDamp = max(0.0, 1.0 - simParams.stepCfg.w * dt);
      let upDir = pieceInfo.upGround.xyz;
      let groundLevel = pieceInfo.upGround.w;
      let isGlass = (aliveBits & 2u) != 0u;
      let minHalf = min(pieceInfo.extentsRad.x, min(pieceInfo.extentsRad.y, pieceInfo.extentsRad.z));
      let collHalf = select(
        mix(minHalf, pieceInfo.extentsRad.w, 0.35),
        max(0.015, minHalf * 1.15),
        isGlass
      );
      let restitution = pieceInfo.materialCfg.x;
      let friction = pieceInfo.materialCfg.y;

      for (var stepIdx = 0u; stepIdx < subSteps; stepIdx = stepIdx + 1u) {
        // Gravity + drag integration.
        vel = (vel - upDir * (grav * dt)) * linDamp;
        angVel = angVel * angDamp;
        pos = pos + vel * dt;

        // Quaternion integration: q' = normalize(q + 0.5 * dt * (w, 0) * q).
        let omegaQ = vec4f(angVel, 0.0);
        let dq = quatMul(omegaQ, quat) * (0.5 * dt);
        let nextQ = quat + dq;
        let qLen = length(nextQ);
        quat = select(vec4f(0.0, 0.0, 0.0, 1.0), nextQ / qLen, qLen > 1e-6);

        // Ground plane collision along the tile's local ENU Up axis.
        let heightAbove = dot(pos, upDir) - groundLevel;
        var onGround = false;
        if (heightAbove <= collHalf) {
          onGround = true;
          pos = pos + upDir * (collHalf - heightAbove);
          let vn = dot(vel, upDir);
          let vTan = vel - upDir * vn;
          let bounceVn = select(0.0, -vn * restitution, vn < -0.45);
          let tanScale = max(0.0, 1.0 - friction * (0.35 + abs(vn) * 0.12));
          vel = vTan * tanScale + upDir * bounceVn;
          // Ground contact induces roll damping and settles flat shards.
          angVel = angVel * max(0.0, 1.0 - friction * 0.55);
          if (abs(vn) < 0.45 && length(vTan) < 0.25) {
            angVel = angVel * 0.65;
          }
        }

        let linSpeed = length(vel);
        let angSpeed = length(angVel);
        if (onGround && linSpeed < simParams.sleepCfg.x && angSpeed < simParams.sleepCfg.y) {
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
