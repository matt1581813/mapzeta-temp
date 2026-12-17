import {
  RB_BODY_DYNAMIC,
  RB_IMPACT_OUT_BYTES,
  RB_POSE_OUT_BYTES,
  RB_SHAPE_BOX,
  RB_SHAPE_CONVEX_HULL,
  RB_STATE_SLEEPING,
  readRigidBodyImpact,
  readRigidBodyPose,
  unpackSlot,
  unpackStateBits,
} from '../../../../shared/protocol/RigidBodyProtocol.js';
import type { RbBodyDesc, RbImpactOut } from '../../../../shared/protocol/RigidBodyProtocol.js';
import { createRigidBodyWorldFrame } from '../../../../shared/rigidBody/RigidBodyFrame.js';
import { getDestructionMaterialPreset } from '../../../../shared/destruction/DestructionMaterialPresets.js';
import {
  ENV_FIELDS_MAX,
  ENV_STATIC_BOXES_MAX,
  FIXED_DT,
  MAX_DELTA_SECONDS,
  MAX_LAUNCH_PREDICT_SECONDS,
  MAX_PIECES,
  POSE_ANCHOR_BYTES,
  POSE_ANCHOR_FLOATS,
  ensureCpuPoseAnchors,
  ensureGroupSimTransform,
  evaluatePieceDisplayPose,
  extractAngularVelocityFromQuats,
  fieldFalloffCode,
  fieldKindCode,
  hasActiveFractures,
  resolveFieldToSimFrame,
  uploadFrameUniforms,
  useRigidBodyBackend,
  writePoseAnchorRecord,
  type FractureGpuState,
  type FractureGroupRecord,
  type FractureRuntimeState,
} from './FractureRuntimeTypes.js';

/**
 * Synchronize committed fracture pieces with the Resource Worker Rapier3D WASM world.
 * Called only after frame submission (`commitMountedFracture`) or non-transactional mounts,
 * guaranteeing rejected frames never leak ghost rigid bodies into the physics world.
 */
export function syncMountedRigidBodies(
  s: FractureRuntimeState,
  addedSlots: readonly number[],
  removedSlots: readonly number[]
): void {
  if (!useRigidBodyBackend(s) || s.rigidBody === undefined) {
    return;
  }

  if (s.worldFrame === undefined && addedSlots.length > 0) {
    const seedPiece = s.pieces.get(addedSlots[0]!);
    const seedGroup =
      seedPiece === undefined
        ? undefined
        : s.groups.find((g) => g.fractureId === seedPiece.fractureId && !g.retired);
    if (seedPiece !== undefined && seedGroup !== undefined) {
      s.worldFrame = createRigidBodyWorldFrame(
        seedGroup.worldMatrix,
        seedGroup.upLocal,
        seedGroup.groundLevelLocal,
        seedPiece.livePos
      );
      const effectiveGravity = s.gravityOverride ?? Math.abs(seedGroup.gravity);
      s.gravity = effectiveGravity;
      if (
        !s.rigidBody.ensureStarted({
          gravity: [0, 0, -effectiveGravity],
          fixedDt: FIXED_DT,
          minImpulse: 0.4,
          minClosingSpeed: 0.35,
        })
      ) {
        s.worldFrame = undefined;
        return;
      }
      s.rigidBody.setGround([0, 0, 1], s.worldFrame.groundOffset, 0.28, 0.65);
      s.onWorldFrameReady?.(s.worldFrame);
      if (s.pendingFields.size > 0) {
        for (const pendingField of s.pendingFields.values()) {
          s.rigidBody.upsertField(resolveFieldToSimFrame(pendingField, s.worldFrame));
        }
        s.pendingFields.clear();
      }
    }
  }

  if (removedSlots.length > 0) {
    s.rigidBody.removeBodies(removedSlots);
  }

  if (addedSlots.length === 0 || s.worldFrame === undefined) {
    return;
  }

  const groupById = new Map<number, FractureGroupRecord>();
  for (let i = 0; i < s.groups.length; i++) {
    const g = s.groups[i]!;
    if (!g.retired) {
      groupById.set(g.fractureId, g);
    }
  }

  const descs: RbBodyDesc[] = [];
  const hullChunks: Float32Array[] = [];
  let hullVertCursor = 0;

  for (let i = 0; i < addedSlots.length; i++) {
    const slot = addedSlots[i]!;
    const piece = s.pieces.get(slot);
    if (piece === undefined || !piece.alive) {
      continue;
    }
    const grp = groupById.get(piece.fractureId);
    if (grp === undefined) {
      continue;
    }
    const xform = ensureGroupSimTransform(s, grp);
    if (xform === undefined) {
      continue;
    }

    xform.localPointToSim(piece.livePos, s.tmpPosSim);
    xform.localQuatToSim(piece.liveQuat, s.tmpQuatSim);
    xform.localVectorToSim(piece.liveVel, s.tmpVelSim);
    xform.localAngularToSim(piece.liveAngVel, s.tmpAngSim);

    const sx = xform.scaleLocalToSim[0];
    const sy = xform.scaleLocalToSim[1];
    const sz = xform.scaleLocalToSim[2];
    // Keep glass box half-thickness >= 3cm so shards collide reliably against the ground without
    // expensive TOI CCD sweeps, while insetting box half-extents (0.62x for radial triangular
    // glass wedges, 0.86x for solid chunks) so newborn siblings do not overlap and self-brake.
    const minHalf = piece.translucent ? 0.03 : 0.025;
    const boxInset = piece.translucent ? 0.62 : 0.86;
    const hx = Math.max(minHalf, piece.extents[0] * sx * boxInset);
    const hy = Math.max(minHalf, piece.extents[1] * sy * boxInset);
    const hz = Math.max(minHalf, piece.extents[2] * sz * boxInset);

    let shapeKind: 0 | 1 = RB_SHAPE_BOX;
    let hullVertOffset = 0;
    let hullVertCount = 0;
    // Use compact <=12-vertex convex hulls only for small single-click solid fractures; dense
    // multi-hundred-piece barrages, glass, and L2+ shards use analytic SAT OBB boxes for 5x faster
    // Rapier narrowphase and steady 60Hz authoritative updates.
    const allowConvexHull =
      !piece.translucent &&
      piece.fractureLevel <= 1 &&
      piece.localPositions.length >= 12 &&
      s.pieces.size <= 96 &&
      addedSlots.length <= 24;
    if (allowConvexHull) {
      const srcVertCount = (piece.localPositions.length / 3) | 0;
      const maxHullVerts = 12;
      const step = srcVertCount > maxHullVerts ? srcVertCount / maxHullVerts : 1;
      const sampledCount = srcVertCount > maxHullVerts ? maxHullVerts : srcVertCount;
      const chunk = new Float32Array(sampledCount * 3);
      for (let k = 0; k < sampledCount; k++) {
        const v = Math.min(srcVertCount - 1, Math.floor(k * step));
        chunk[k * 3] = piece.localPositions[v * 3]! * sx;
        chunk[k * 3 + 1] = piece.localPositions[v * 3 + 1]! * sy;
        chunk[k * 3 + 2] = piece.localPositions[v * 3 + 2]! * sz;
      }
      shapeKind = RB_SHAPE_CONVEX_HULL;
      hullVertOffset = hullVertCursor;
      hullVertCount = sampledCount;
      hullVertCursor += sampledCount;
      hullChunks.push(chunk);
    }

    const inlinePieceMat = piece.resolvedMaterial;
    const matPreset =
      inlinePieceMat === undefined ? getDestructionMaterialPreset(piece.material) : undefined;
    descs.push({
      slot,
      flags: RB_BODY_DYNAMIC,
      shapeKind,
      hullVertOffset,
      hullVertCount,
      mass: Math.max(0.05, piece.mass),
      restitution: inlinePieceMat?.restitution ?? matPreset!.restitution,
      friction: inlinePieceMat?.friction ?? matPreset!.friction,
      pos: [s.tmpPosSim[0], s.tmpPosSim[1], s.tmpPosSim[2]],
      linearDamping: inlinePieceMat?.linearDamping ?? matPreset!.linearDamping,
      quat: [s.tmpQuatSim[0], s.tmpQuatSim[1], s.tmpQuatSim[2], s.tmpQuatSim[3]],
      linVel: [s.tmpVelSim[0], s.tmpVelSim[1], s.tmpVelSim[2]],
      angularDamping: inlinePieceMat?.angularDamping ?? matPreset!.angularDamping,
      angVel: [s.tmpAngSim[0], s.tmpAngSim[1], s.tmpAngSim[2]],
      collisionGroups: 0,
      halfExtents: [hx, hy, hz],
    });
  }

  if (descs.length === 0) {
    return;
  }

  let mergedHull: Float32Array<ArrayBuffer> | undefined;
  if (hullVertCursor > 0) {
    mergedHull = new Float32Array(new ArrayBuffer(hullVertCursor * 3 * 4));
    let floatOffset = 0;
    for (let i = 0; i < hullChunks.length; i++) {
      const c = hullChunks[i]!;
      mergedHull.set(c, floatOffset);
      floatOffset += c.length;
    }
  }

  s.rigidBody.addBodies(descs, mergedHull);
}

/**
 * Consume newest asynchronous Rapier3D WASM step results, upload pose anchors when changed,
 * dispatch the high-refresh GPU pose interpolation compute pass, and schedule the next WASM step.
 */
export function encodeRigidBodyPhysics(
  s: FractureRuntimeState,
  encoder: GPUCommandEncoder,
  gpu: FractureGpuState,
  nowMs: number
): boolean {
  const rb = s.rigidBody!;
  if (s.interpEpochMs === undefined) {
    s.interpEpochMs = nowMs;
  }
  const nowSec = Math.max(0, (nowMs - s.interpEpochMs) * 0.001);
  s.interpLastNowSec = nowSec;
  const anchors = ensureCpuPoseAnchors(s);

  // 0. Anchor any freshly mounted pieces (interpArrivalSec < 0) to the exact live frame clock
  //    so frame-1 takeoff starts at elapsed = 0 without inheriting stale timestamps.
  let syncedNewArrivals = false;
  for (const piece of s.pieces.values()) {
    if (piece.alive && piece.interpArrivalSec < 0) {
      piece.interpArrivalSec = nowSec;
      writePoseAnchorRecord(anchors.f32, anchors.u32, piece.globalPieceIndex * POSE_ANCHOR_FLOATS, piece);
      syncedNewArrivals = true;
    }
  }
  if (syncedNewArrivals) {
    s.rigidBodyUploadSerial++;
  }

  // 1. Consume the newest arrived asynchronous WASM step result (if any) and update GPU pose anchors
  //    with monotonic C0-continuous transitions from the exact current on-screen display pose.
  const stepRes = rb.takeLatestStepResult();
  if (stepRes !== undefined) {
    const deltaTicks = Math.max(1, stepRes.tick - s.rigidBodyLastTick);
    const stepSpanSec = deltaTicks * FIXED_DT;
    const invDt = 1 / stepSpanSec;
    const smoothSpanSec = Math.min(0.036, Math.max(FIXED_DT, stepSpanSec));

    if (stepRes.poseCount > 0) {
      const groupByIndex = new Map<number, FractureGroupRecord>();
      for (let i = 0; i < s.groups.length; i++) {
        const g = s.groups[i]!;
        if (!g.retired) {
          groupByIndex.set(g.groupIndex, g);
        }
      }
      const poseView = new DataView(stepRes.posesBuffer);
      for (let i = 0; i < stepRes.poseCount; i++) {
        readRigidBodyPose(poseView, i * RB_POSE_OUT_BYTES, s.tmpPoseOut);
        const slot = unpackSlot(s.tmpPoseOut.slotAndState);
        const stateBits = unpackStateBits(s.tmpPoseOut.slotAndState);
        const piece = s.pieces.get(slot);
        if (piece === undefined || !piece.alive) {
          continue;
        }
        const grp = groupByIndex.get(piece.groupIndex);
        const xform = grp === undefined ? undefined : ensureGroupSimTransform(s, grp);
        if (xform === undefined) {
          continue;
        }

        // Sample the live on-screen display pose before overwriting authoritative target so the
        // GPU interpolation window transitions C0-continuously without visual pops or rewinds.
        evaluatePieceDisplayPose(
          piece,
          nowSec,
          s.gravity,
          MAX_LAUNCH_PREDICT_SECONDS,
          s.tmpDispPos,
          s.tmpDispQuat
        );

        const prevAuthX = piece.livePos[0];
        const prevAuthY = piece.livePos[1];
        const prevAuthZ = piece.livePos[2];
        s.tmpPrevQuat[0] = piece.liveQuat[0];
        s.tmpPrevQuat[1] = piece.liveQuat[1];
        s.tmpPrevQuat[2] = piece.liveQuat[2];
        s.tmpPrevQuat[3] = piece.liveQuat[3];

        xform.simPoseToLocal(s.tmpPoseOut.pos, s.tmpPoseOut.quat, s.tmpPosLocal, s.tmpQuatLocal);

        const moveDx = s.tmpPosLocal[0] - prevAuthX;
        const moveDy = s.tmpPosLocal[1] - prevAuthY;
        const moveDz = s.tmpPosLocal[2] - prevAuthZ;
        const remDx = s.tmpPosLocal[0] - s.tmpDispPos[0];
        const remDy = s.tmpPosLocal[1] - s.tmpDispPos[1];
        const remDz = s.tmpPosLocal[2] - s.tmpDispPos[2];
        const jumpDist = Math.hypot(remDx, remDy, remDz);
        // Prevent any visual rewind if a brief frame-1 launch prediction slightly passed the
        // first authoritative Rapier step: never interpolate backwards against the step vector.
        const overshot =
          moveDx * moveDx + moveDy * moveDy + moveDz * moveDz > 1e-6 &&
          remDx * moveDx + remDy * moveDy + remDz * moveDz < 0;
        const snapToGoal = jumpDist > 12 || overshot;
        piece.interpStartPos[0] = snapToGoal ? s.tmpPosLocal[0] : s.tmpDispPos[0];
        piece.interpStartPos[1] = snapToGoal ? s.tmpPosLocal[1] : s.tmpDispPos[1];
        piece.interpStartPos[2] = snapToGoal ? s.tmpPosLocal[2] : s.tmpDispPos[2];
        piece.interpStartQuat[0] = snapToGoal ? s.tmpQuatLocal[0] : s.tmpDispQuat[0];
        piece.interpStartQuat[1] = snapToGoal ? s.tmpQuatLocal[1] : s.tmpDispQuat[1];
        piece.interpStartQuat[2] = snapToGoal ? s.tmpQuatLocal[2] : s.tmpDispQuat[2];
        piece.interpStartQuat[3] = snapToGoal ? s.tmpQuatLocal[3] : s.tmpDispQuat[3];

        piece.livePos[0] = s.tmpPosLocal[0];
        piece.livePos[1] = s.tmpPosLocal[1];
        piece.livePos[2] = s.tmpPosLocal[2];
        piece.liveQuat[0] = s.tmpQuatLocal[0];
        piece.liveQuat[1] = s.tmpQuatLocal[1];
        piece.liveQuat[2] = s.tmpQuatLocal[2];
        piece.liveQuat[3] = s.tmpQuatLocal[3];
        piece.interpArrivalSec = nowSec;
        piece.interpSpanSec = smoothSpanSec;

        const isSleeping = (stateBits & RB_STATE_SLEEPING) !== 0;
        piece.sleeping = isSleeping;
        if (isSleeping) {
          piece.liveVel[0] = 0;
          piece.liveVel[1] = 0;
          piece.liveVel[2] = 0;
          piece.liveAngVel[0] = 0;
          piece.liveAngVel[1] = 0;
          piece.liveAngVel[2] = 0;
          piece.interpStartPos[0] = piece.livePos[0];
          piece.interpStartPos[1] = piece.livePos[1];
          piece.interpStartPos[2] = piece.livePos[2];
          piece.interpStartQuat[0] = piece.liveQuat[0];
          piece.interpStartQuat[1] = piece.liveQuat[1];
          piece.interpStartQuat[2] = piece.liveQuat[2];
          piece.interpStartQuat[3] = piece.liveQuat[3];
        } else {
          piece.liveVel[0] = (piece.livePos[0] - prevAuthX) * invDt;
          piece.liveVel[1] = (piece.livePos[1] - prevAuthY) * invDt;
          piece.liveVel[2] = (piece.livePos[2] - prevAuthZ) * invDt;
          extractAngularVelocityFromQuats(s.tmpPrevQuat, piece.liveQuat, invDt, piece.liveAngVel);
        }

        writePoseAnchorRecord(anchors.f32, anchors.u32, slot * POSE_ANCHOR_FLOATS, piece);
      }
      s.rigidBodyUploadSerial++;
      s.rigidBodyPendingAlign = false;
    }

    if (stepRes.impactCount > 0) {
      s.rigidBodyImpacts += stepRes.impactCount;
      if (s.onRigidBodyImpacts !== undefined) {
        const impactView = new DataView(stepRes.impactsBuffer);
        const list: RbImpactOut[] = new Array(stepRes.impactCount);
        for (let i = 0; i < stepRes.impactCount; i++) {
          readRigidBodyImpact(impactView, i * RB_IMPACT_OUT_BYTES, s.tmpImpactOut);
          list[i] = {
            slotA: s.tmpImpactOut.slotA,
            slotB: s.tmpImpactOut.slotB,
            impulse: s.tmpImpactOut.impulse,
            closingSpeed: s.tmpImpactOut.closingSpeed,
            point: [s.tmpImpactOut.point[0], s.tmpImpactOut.point[1], s.tmpImpactOut.point[2]],
            flags: s.tmpImpactOut.flags,
          };
        }
        s.onRigidBodyImpacts(list);
      }
    }

    s.rigidBodyLastTick = stepRes.tick;
    s.rigidBodyLastStepMs = stepRes.stepMs;
    s.simulationTick = stepRes.tick;
    s.activePhysicsPieces = stepRes.awakeCount;

    const liveFields = stepRes.activeFieldCount ?? rb.activeFieldCount;
    if (liveFields === 0 && stepRes.awakeCount === 0 && stepRes.bodyCount > 0 && hasActiveFractures(s)) {
      if (s.sleepState === 'active') {
        s.sleepState = 'sleepPending';
        s.rigidBodyPendingAlign = true;
      } else if (s.sleepState === 'sleepPending' && !s.rigidBodyPendingAlign) {
        s.sleepState = 'sleeping';
      }
    } else if (stepRes.awakeCount > 0 || liveFields > 0) {
      s.sleepState = 'active';
    }
  }

  // 2. Upload updated pose anchors only when a new Rapier3D snapshot arrived (0 bytes/frame otherwise).
  const needsAnchorUpload = s.rigidBodyUploadSerial > s.rigidBodyCommittedUploadSerial;
  if (needsAnchorUpload && s.pieceHighWater > 0) {
    gpu.device.queue.writeBuffer(
      gpu.poseAnchors.buffer,
      0,
      anchors.buf,
      0,
      s.pieceHighWater * POSE_ANCHOR_BYTES
    );
  }

  // 3. Dispatch ultra-light GPU pose interpolation/extrapolation pass every active render frame so
  //    60Hz authoritative Rapier snapshots play back at full 120/144/240Hz smoothness with exact TAA
  //    motion vectors, while settled sleeping scenes execute 0 GPU compute dispatches.
  const shouldInterpolate =
    s.pieceHighWater > 0 && (s.sleepState === 'active' || s.rigidBodyPendingAlign || needsAnchorUpload);
  let dispatchedGpu = false;
  if (shouldInterpolate) {
    const nextMatSlot: 0 | 1 = s.matCurrSlot === 0 ? 1 : 0;
    const alignBoth = s.rigidBodyPendingAlign && !needsAnchorUpload;
    s.interpParamsF32[0] = nowSec;
    s.interpParamsF32[1] = s.gravity;
    s.interpParamsF32[2] = MAX_LAUNCH_PREDICT_SECONDS;
    s.interpParamsF32[3] = alignBoth ? 1 : 0;
    s.interpParamsU32[4] = s.pieceHighWater;
    s.interpParamsU32[5] = MAX_PIECES;
    s.interpParamsU32[6] = nextMatSlot;
    s.interpParamsU32[7] = s.matCurrSlot;
    gpu.device.queue.writeBuffer(gpu.interpParams.buffer, 0, s.interpParamsBuf);

    const pass = encoder.beginComputePass({ label: 'fracture pose interpolation' });
    pass.setPipeline(gpu.interpPipeline);
    pass.setBindGroup(0, gpu.interpBindGroup);
    pass.dispatchWorkgroups(Math.ceil(s.pieceHighWater / 64));
    pass.end();

    s.pendingCommit = {
      nextStateReadSlot: s.stateReadSlot,
      nextMatCurrSlot: nextMatSlot,
      nextTick: s.simulationTick,
      nextAccumulator: s.accumulatorSeconds,
      nextLastTimeMs: nowMs,
      readbackSlotIndex: -1,
      dispatched: 1,
      rigidBodyUploadSerial: s.rigidBodyUploadSerial,
      clearRigidBodyAlign: alignBoth,
    };
    dispatchedGpu = true;
  } else {
    s.pendingCommit = undefined;
  }

  // 4. Schedule next asynchronous fixed-step batch on Resource Worker under single in-flight backpressure.
  //    Cap catch-up substeps to 1..2 so an occasional heavy frame never snowballs into 4-step stalls.
  if (s.sleepState === 'active' && s.worldFrame !== undefined && hasActiveFractures(s)) {
    const rawDt =
      s.rigidBodyLastEncodeMs === undefined
        ? FIXED_DT
        : Math.min(MAX_DELTA_SECONDS, Math.max(0, (nowMs - s.rigidBodyLastEncodeMs) * 0.001));
    s.rigidBodyLastEncodeMs = nowMs;
    const maxStepBudget = s.rigidBodyLastStepMs > 8 ? 1 : 2;
    s.rigidBodyAccumSeconds = Math.min(FIXED_DT * maxStepBudget, s.rigidBodyAccumSeconds + rawDt);
    const subSteps = Math.min(maxStepBudget, Math.floor(s.rigidBodyAccumSeconds / FIXED_DT));
    if (subSteps > 0 && rb.canRequestStep) {
      if (rb.requestStep(subSteps, true)) {
        s.rigidBodyAccumSeconds -= subSteps * FIXED_DT;
      }
    }
  }

  uploadFrameUniforms(s, gpu);
  return dispatchedGpu;
}

/** Pack active GPU physics fields and inset static AABB proxies into the GPU env storage buffer when dirty. */
export function packGpuEnvData(
  s: FractureRuntimeState,
  gpu: FractureGpuState
): {
  readonly fieldCount: number;
  readonly staticBoxCount: number;
  readonly oneShotIds: readonly number[];
} {
  const oneShotIds: number[] = [];
  let fieldCount = 0;
  const f32 = s.gpuEnvF32;

  if (s.gpuEnvDirty) {
    f32.fill(0);
  }

  for (const entry of s.gpuFields.values()) {
    if (fieldCount >= ENV_FIELDS_MAX) {
      break;
    }
    const d = entry.desc;
    if (d.oneShot) {
      oneShotIds.push(d.id);
    }
    if (s.gpuEnvDirty) {
      const base = fieldCount * 16;
      f32[base] = fieldKindCode(d.kind);
      f32[base + 1] = fieldFalloffCode(d.falloff);
      f32[base + 2] = d.oneShot ? 1 : 0;
      f32[base + 3] = d.angularStrength;
      f32[base + 4] = d.center[0];
      f32[base + 5] = d.center[1];
      f32[base + 6] = d.center[2];
      f32[base + 7] = d.radius;
      f32[base + 8] = d.axis[0];
      f32[base + 9] = d.axis[1];
      f32[base + 10] = d.axis[2];
      f32[base + 11] = d.height;
      f32[base + 12] = d.strength;
      f32[base + 13] = d.upwardLift;
      f32[base + 14] = d.inwardPull;
      f32[base + 15] = d.turbulence;
    }
    fieldCount++;
  }

  const staticBoxCount = Math.min(ENV_STATIC_BOXES_MAX, s.gpuStaticBoxes.length);
  if (s.gpuEnvDirty) {
    const boxBaseFloats = ENV_FIELDS_MAX * 16; // 256 floats (byte offset 1024)
    for (let i = 0; i < staticBoxCount; i++) {
      const b = s.gpuStaticBoxes[i]!;
      const base = boxBaseFloats + i * 8;
      f32[base] = b.min[0];
      f32[base + 1] = b.min[1];
      f32[base + 2] = b.min[2];
      f32[base + 3] = b.restitution;
      f32[base + 4] = b.max[0];
      f32[base + 5] = b.max[1];
      f32[base + 6] = b.max[2];
      f32[base + 7] = b.friction;
    }
    gpu.device.queue.writeBuffer(gpu.envData.buffer, 0, s.gpuEnvBuf);
    s.gpuEnvDirty = false;
  }

  return { fieldCount, staticBoxCount, oneShotIds };
}
