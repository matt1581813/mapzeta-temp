// High-refresh GPU rigid-body pose interpolation & bounded ballistic extrapolation shader.
// Bridges 60Hz asynchronous Rapier3D WASM authoritative physics snapshots to 120/144/240Hz render
// frames with C0-continuous transitions, shortest-arc quaternion blending, ground clamping, and
// exact per-render-frame dual-slot 3x4 matrices for artifact-free TAA motion vectors.

struct FractureInterpParams {
  // x: nowSec (relative to runtime epoch), y: gravity, z: maxExtrapSec, w: alignPrevFlag (>0.5 aligns prev=curr)
  timeCfg: vec4f,
  // x: pieceCount, y: maxPieces, z: currMatSlot (0 or 1), w: prevMatSlot (0 or 1)
  layoutCfg: vec4u,
}

struct FracturePoseAnchor {
  // xyz: display-space interpolation start position, w: interpolation span in seconds
  startPosSpan: vec4f,
  // xyzw: unit start orientation quaternion
  startQuat: vec4f,
  // xyz: authoritative Rapier position, w: arrival timestamp in seconds
  goalPosArrival: vec4f,
  // xyzw: unit authoritative Rapier orientation quaternion
  goalQuat: vec4f,
  // xyz: local linear velocity, w: bitcast<f32>(flags: bit0=alive, bit1=sleeping, bit2=applyGravity)
  velFlags: vec4f,
  // xyz: local angular velocity (rad/s), w: reserved
  angVelPad: vec4f,
}

struct FracturePieceInit {
  centroidMass: vec4f,
  extentsRad: vec4f,
  upGround: vec4f,
  materialCfg: vec4f,
  aeroCfg: vec4f,
  ownerInfo: vec4u,
}

@group(0) @binding(0) var<uniform> interpParams: FractureInterpParams;
@group(0) @binding(1) var<storage, read> poseAnchors: array<FracturePoseAnchor>;
@group(0) @binding(2) var<storage, read> pieceInit: array<FracturePieceInit>;
@group(0) @binding(3) var<storage, read_write> pieceMats: array<vec4f>;

fn interpQuatMul(a: vec4f, b: vec4f) -> vec4f {
  return vec4f(
    a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z
  );
}

fn nlerpShortest(qa: vec4f, qb: vec4f, alpha: f32) -> vec4f {
  let signFlip = select(1.0, -1.0, dot(qa, qb) < 0.0);
  let blended = qa + (qb * signFlip - qa) * alpha;
  let len = length(blended);
  return select(vec4f(0.0, 0.0, 0.0, 1.0), blended / len, len > 1e-6);
}

fn writeInterpMatrix(matSlot: u32, pieceIdx: u32, q: vec4f, pos: vec3f) {
  let maxPieces = interpParams.layoutCfg.y;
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

@compute @workgroup_size(64)
fn interpolateFracturePoses(@builtin(global_invocation_id) gid: vec3u) {
  let pieceIdx = gid.x;
  let pieceCount = interpParams.layoutCfg.x;
  if (pieceIdx >= pieceCount) {
    return;
  }

  let anchor = poseAnchors[pieceIdx];
  let flags = bitcast<u32>(anchor.velFlags.w);
  if ((flags & 1u) == 0u) {
    return;
  }

  let goalPos = anchor.goalPosArrival.xyz;
  let goalQuat = anchor.goalQuat;
  var pos = goalPos;
  var quat = goalQuat;

  let isSleeping = (flags & 2u) != 0u;
  if (!isSleeping) {
    let nowSec = interpParams.timeCfg.x;
    let arrivalSec = anchor.goalPosArrival.w;
    let elapsed = max(0.0, nowSec - arrivalSec);
    let span = max(0.0, anchor.startPosSpan.w);

    if (span > 1e-4) {
      // Strict monotonic interpolation between previous and latest authoritative Rapier poses.
      // Clamping at alpha = 1.0 eliminates overshoot-then-rewind snap-back artifacts completely.
      let alpha = clamp(elapsed / span, 0.0, 1.0);
      pos = mix(anchor.startPosSpan.xyz, goalPos, alpha);
      quat = nlerpShortest(anchor.startQuat, goalQuat, alpha);
    } else {
      // Newly mounted shard waiting for its very first Rapier step (bounded to <= 1 fixed tick).
      let extraDt = min(elapsed, interpParams.timeCfg.z);
      let pieceInfo = pieceInit[pieceIdx];
      let upDir = pieceInfo.upGround.xyz;
      let groundLevel = pieceInfo.upGround.w;
      let grav = select(0.0, interpParams.timeCfg.y * pieceInfo.materialCfg.z, (flags & 4u) != 0u);

      pos = goalPos + anchor.velFlags.xyz * extraDt - upDir * (0.5 * grav * extraDt * extraDt);
      let minHalf = max(
        0.02,
        min(pieceInfo.extentsRad.x, min(pieceInfo.extentsRad.y, pieceInfo.extentsRad.z))
      );
      let heightAbove = dot(pos, upDir) - groundLevel;
      if (heightAbove < minHalf) {
        pos = pos + upDir * (minHalf - heightAbove);
      }

      let dq = interpQuatMul(vec4f(anchor.angVelPad.xyz, 0.0), goalQuat) * (0.5 * extraDt);
      let nextQ = goalQuat + dq;
      let qLen = length(nextQ);
      quat = select(goalQuat, nextQ / qLen, qLen > 1e-6);
    }
  }

  let currMatSlot = interpParams.layoutCfg.z;
  writeInterpMatrix(currMatSlot, pieceIdx, quat, pos);
  if (interpParams.timeCfg.w > 0.5 || isSleeping) {
    let prevMatSlot = interpParams.layoutCfg.w;
    writeInterpMatrix(prevMatSlot, pieceIdx, quat, pos);
  }
}
