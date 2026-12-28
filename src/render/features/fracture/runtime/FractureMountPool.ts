import { Matrix4 } from '@cesium/core';
import { encodePositionHighLow } from '../../../gpu/coordinates/encodePositionHighLow.js';
import type { NormalizedModelStyleTarget } from '../../../../shared/protocol/ModelStyleProtocol.js';
import { RigidBodyGroupTransform } from '../../../../shared/rigidBody/RigidBodyFrame.js';
import {
  getDestructionMaterialPreset,
  type ResolvedDestructionMaterial,
} from '../../../../shared/destruction/DestructionMaterialPresets.js';
import {
  GROUP_FRAME_BYTES,
  MAT_PER_PIECE_BYTES,
  MAX_GROUPS,
  MAX_INDICES,
  MAX_PIECES,
  MAX_VERTICES,
  PIECE_BOUNDS_SPAN_BYTES,
  PIECE_INIT_BYTES,
  PIECE_META_BYTES,
  POSE_ANCHOR_BYTES,
  POSE_ANCHOR_FLOATS,
  STATE_HEADER_BYTES,
  STATE_PER_PIECE_BYTES,
  USAGE_COPY_DST,
  USAGE_COPY_SRC,
  VERTEX_STRIDE_BYTES,
  computePieceAeroDragK,
  createSharedGpuWorldFrame,
  ensureCpuPoseAnchors,
  isIdentityMatrix4,
  materialCodeForPreset,
  notifyGpuWorldFrameIfReady,
  resolveFieldToSimFrame,
  rotateVecByQuat,
  useRigidBodyBackend,
  writePoseAnchorRecord,
  writeQuatMatrix3x4,
  type FractureGpuState,
  type FractureGroupRecord,
  type FractureMountDescriptor,
  type FractureMountRollback,
  type FractureRuntimeState,
  type GpuActiveFieldEntry,
  type MountedFracture,
  type PieceCpuRecord,
} from './FractureRuntimeTypes.js';
import {
  allocFractureBuffer,
  ensureFractureGpuState,
  freeFractureBuffer,
  releaseFractureGpuPool,
} from './FractureGpuResources.js';
import { syncMountedRigidBodies } from './FracturePoseSync.js';

export function rejectPendingPoseReads(
  s: FractureRuntimeState,
  reason: string,
  onlyPieceIndex?: number
): void {
  let write = 0;
  for (let i = 0; i < s.pendingPoseReads.length; i++) {
    const req = s.pendingPoseReads[i]!;
    if (onlyPieceIndex !== undefined && req.pieceIndex !== onlyPieceIndex) {
      s.pendingPoseReads[write++] = req;
      continue;
    }
    if (req.encodedHandle !== undefined) {
      freeFractureBuffer(s.backend, req.encodedHandle);
      req.encodedHandle = undefined;
    }
    req.reject(new Error(reason));
  }
  s.pendingPoseReads.length = write;
}

/**
 * Snapshot CPU ownership only. Geometry arrays and immutable package data
 * remain shared. GPU data stays untouched until the frame is submitted.
 */
export function captureMountState(s: FractureRuntimeState): FractureMountRollback {
  const hadGpu = s.gpu !== undefined;
  const groups = s.groups.map((group) => ({
    group,
    retired: group.retired,
    slots: group.pieceIndices.slice(),
  }));

  const pieces = new Map(s.pieces);
  const generations = s.pieceGenerations.slice();
  const freeGroups = s.freeGroupSlots.slice();
  const freePieces = s.freePieceSlots.slice();

  const groupHighWater = s.groupHighWater;
  const pieceHighWater = s.pieceHighWater;
  const vertexCursor = s.vertexCursor;
  const opaqueIndexCursor = s.opaqueIndexCursor;
  const glassIndexCursor = s.glassIndexCursor;
  const opaqueAlive = s.opaqueAlivePieces;
  const glassAlive = s.glassAlivePieces;
  const recycled = s.recycledFractures;
  const gravity = s.gravity;
  const wakeRevision = s.wakeRevision;
  const sleepState = s.sleepState;
  const zeroReads = s.consecutiveZeroReads;
  const activePhysics = s.activePhysicsPieces;
  const lastEncode = s.lastEncodeTimeMs;
  const accumulator = s.accumulatorSeconds;
  const savedWorldFrame = s.worldFrame;
  const savedWorldFrameNotified = s.worldFrameNotified;
  const savedGpuSimTime = s.gpuSimTimeSeconds;
  const savedGpuHasPrevGrid = s.gpuHasPrevGrid;
  const savedGpuEnvDirty = s.gpuEnvDirty;
  const savedGpuFields = new Map<number, GpuActiveFieldEntry>();
  for (const [k, v] of s.gpuFields) {
    savedGpuFields.set(k, { desc: v.desc, elapsedSeconds: v.elapsedSeconds });
  }
  const savedPendingFields = new Map(s.pendingFields);

  return {
    uploads: [],
    rbAddedSlots: [],
    rbRemovedSlots: [],
    staging: undefined,
    finished: false,

    restore: () => {
      s.groups.length = 0;

      for (const saved of groups) {
        saved.group.retired = saved.retired;
        saved.group.pieceIndices.length = 0;

        for (const slot of saved.slots) {
          saved.group.pieceIndices.push(slot);
        }

        s.groups.push(saved.group);
      }

      s.pieces.clear();
      if (s.cpuPoseAnchorsF32 !== undefined && s.cpuPoseAnchorsU32 !== undefined) {
        s.cpuPoseAnchorsU32.fill(0);
      }
      for (const [slot, piece] of pieces) {
        piece.alive = true;
        s.pieces.set(slot, piece);
        if (s.cpuPoseAnchorsF32 !== undefined && s.cpuPoseAnchorsU32 !== undefined) {
          writePoseAnchorRecord(s.cpuPoseAnchorsF32, s.cpuPoseAnchorsU32, slot * POSE_ANCHOR_FLOATS, piece);
        }
      }

      s.pieceGenerations.set(generations);

      s.freeGroupSlots.length = 0;
      for (const slot of freeGroups) {
        s.freeGroupSlots.push(slot);
      }

      s.freePieceSlots.length = 0;
      for (const slot of freePieces) {
        s.freePieceSlots.push(slot);
      }

      s.groupHighWater = groupHighWater;
      s.pieceHighWater = pieceHighWater;
      s.vertexCursor = vertexCursor;
      s.opaqueIndexCursor = opaqueIndexCursor;
      s.glassIndexCursor = glassIndexCursor;
      s.opaqueAlivePieces = opaqueAlive;
      s.glassAlivePieces = glassAlive;
      s.recycledFractures = recycled;
      s.gravity = gravity;
      s.wakeRevision = wakeRevision;
      s.sleepState = sleepState;
      s.consecutiveZeroReads = zeroReads;
      s.activePhysicsPieces = activePhysics;
      s.lastEncodeTimeMs = lastEncode;
      s.accumulatorSeconds = accumulator;
      s.worldFrame = savedWorldFrame;
      s.worldFrameNotified = savedWorldFrameNotified;
      s.gpuSimTimeSeconds = savedGpuSimTime;
      s.gpuHasPrevGrid = savedGpuHasPrevGrid;
      s.gpuEnvDirty = savedGpuEnvDirty;
      s.gpuFields.clear();
      for (const [k, v] of savedGpuFields) {
        s.gpuFields.set(k, v);
      }
      s.pendingFields.clear();
      for (const [k, v] of savedPendingFields) {
        s.pendingFields.set(k, v);
      }

      if (!hadGpu) {
        releaseFractureGpuPool(s);
      }
    },
  };
}

/**
 * Capture mutable per-piece scratch immediately. Its contents are reused
 * by the next piece before the frame reaches encodePhysics.
 */
export function writeMountBuffer(
  s: FractureRuntimeState,
  destination: GPUBuffer,
  offset: number,
  data: ArrayBuffer | ArrayBufferView<ArrayBuffer>
): void {
  const handle = s.capturingMount;
  if (handle === undefined) {
    s.backend.device.queue.writeBuffer(destination, offset, data);
    return;
  }

  const source =
    data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);

  handle.uploads.push({ destination, offset, bytes: source.slice() });
}

export function prepareMountUploads(s: FractureRuntimeState, handle: FractureMountRollback): void {
  let size = 0;
  for (const upload of handle.uploads) {
    size += upload.bytes.byteLength;
  }

  const staging = allocFractureBuffer(
    s.backend,
    'fracture transaction upload',
    size,
    USAGE_COPY_SRC | USAGE_COPY_DST
  );

  handle.staging = staging;

  let offset = 0;
  for (const upload of handle.uploads) {
    s.backend.device.queue.writeBuffer(staging.buffer, offset, upload.bytes);
    offset += upload.bytes.byteLength;
  }
}

export function encodeMountUploads(s: FractureRuntimeState, encoder: GPUCommandEncoder): void {
  for (let i = 0; i < s.stagedMounts.length; i++) {
    const handle = s.stagedMounts[i]!;
    const staging = handle.staging!;
    let offset = 0;

    for (let j = 0; j < handle.uploads.length; j++) {
      const upload = handle.uploads[j]!;

      encoder.copyBufferToBuffer(
        staging.buffer,
        offset,
        upload.destination,
        upload.offset,
        upload.bytes.byteLength
      );

      offset += upload.bytes.byteLength;
    }
  }
}

export function finishMount(s: FractureRuntimeState, handle: FractureMountRollback): void {
  handle.finished = true;

  const index = s.stagedMounts.indexOf(handle);
  if (index >= 0) {
    s.stagedMounts.splice(index, 1);
  }

  if (handle.staging !== undefined) {
    freeFractureBuffer(s.backend, handle.staging);
    handle.staging = undefined;
  }

  handle.uploads.length = 0;
}

export function retirePieceInternal(
  s: FractureRuntimeState,
  slot: number,
  gpu: FractureGpuState,
  detachFromGroup: boolean
): void {
  const piece = s.pieces.get(slot);
  if (piece === undefined || !piece.alive) {
    return;
  }
  piece.alive = false;
  s.pieces.delete(slot);
  s.pieceGenerations[slot] = ((s.pieceGenerations[slot] ?? 0) + 1) >>> 0;
  s.impactReadbackEpoch = (s.impactReadbackEpoch + 1) >>> 0;
  s.freePieceSlots.push(slot);
  if (piece.translucent) {
    s.glassAlivePieces = Math.max(0, s.glassAlivePieces - 1);
  } else {
    s.opaqueAlivePieces = Math.max(0, s.opaqueAlivePieces - 1);
  }
  if (detachFromGroup) {
    const ownerGroup = s.groups.find((g) => g.fractureId === piece.fractureId);
    if (ownerGroup !== undefined) {
      const idx = ownerGroup.pieceIndices.indexOf(slot);
      if (idx >= 0) {
        ownerGroup.pieceIndices.splice(idx, 1);
      }
    }
  }
  if (s.capturingMount === undefined) {
    rejectPendingPoseReads(s, 'Target fracture piece was retired.', slot);
  }
  // Zero out the retired piece's contiguous GPU index span to degenerate [0, 0, 0] triangles so
  // future reuse of this piece slot can never resurrect orphaned triangles from the vertex pool.
  if (piece.indexCount > 0) {
    const zeroIndices = new Uint32Array(piece.indexCount);
    const targetIndexBuf = piece.translucent ? gpu.glassIndex.buffer : gpu.opaqueIndex.buffer;
    writeMountBuffer(s, targetIndexBuf, piece.indexStart * 4, zeroIndices);
  }
  const zeroAlive = new Uint32Array(1);
  writeMountBuffer(s, gpu.pieceMeta.buffer, slot * PIECE_META_BYTES + 4, zeroAlive);
  writeMountBuffer(s, gpu.pieceInit.buffer, slot * PIECE_INIT_BYTES + 60, zeroAlive);
  writeMountBuffer(s, gpu.poseAnchors.buffer, slot * POSE_ANCHOR_BYTES + 76, zeroAlive);
  writeMountBuffer(s, gpu.pieceBoundsSpan.buffer, slot * PIECE_BOUNDS_SPAN_BYTES + 28, zeroAlive);
  if (s.cpuPoseAnchorsU32 !== undefined) {
    s.cpuPoseAnchorsU32[slot * POSE_ANCHOR_FLOATS + 19] = 0;
  }
}

export function retireGroupInternal(
  s: FractureRuntimeState,
  grp: FractureGroupRecord,
  gpu: FractureGpuState,
  restoredOut: NormalizedModelStyleTarget[],
  removedRigidSlots?: number[]
): void {
  if (grp.retired) {
    return;
  }
  grp.retired = true;
  s.freeGroupSlots.push(grp.groupIndex);
  if (grp.hiddenTarget !== undefined) {
    restoredOut.push(grp.hiddenTarget);
  }
  for (const slot of grp.pieceIndices) {
    const piece = s.pieces.get(slot);
    if (piece !== undefined && piece.fractureId === grp.fractureId) {
      removedRigidSlots?.push(slot);
      retirePieceInternal(s, slot, gpu, false);
    }
  }
  grp.pieceIndices.length = 0;
}

export function mountFractureInternal(
  s: FractureRuntimeState,
  desc: FractureMountDescriptor
): MountedFracture {
  const gpu = ensureFractureGpuState(s);
  const { pkg } = desc;
  const vCount = pkg.vertexMeta.length;
  const iCount = pkg.indices.length;
  const pCount = pkg.pieceCount;
  if (pCount === 0 || vCount === 0 || iCount === 0) {
    throw new Error('Cannot mount empty fracture package.');
  }
  if (pCount > MAX_PIECES || vCount > MAX_VERTICES || iCount > MAX_INDICES) {
    throw new RangeError('Single fracture package exceeds GPU pool ceiling.');
  }

  const recycledHiddenTargets: NormalizedModelStyleTarget[] = [];
  const removedRigidSlots: number[] = [];

  // Capture parent piece reference BEFORE pool recycling/allocation so secondary fracture never
  // hands the parent slot to a child while old indices are still live, nor kills a reused slot.
  const parentPiece =
    desc.parentPieceGlobalIndex !== undefined ? s.pieces.get(desc.parentPieceGlobalIndex) : undefined;

  // Check pool budget; recycle oldest fracture groups FIFO until space is available.
  const needsGroup = s.freeGroupSlots.length === 0 && s.groupHighWater >= MAX_GROUPS;
  const freePieceCapacity = s.freePieceSlots.length + (MAX_PIECES - s.pieceHighWater);
  const needsPieces = pCount > freePieceCapacity;
  const needsVerts = s.vertexCursor + vCount > MAX_VERTICES;
  const needsIdx = desc.translucent
    ? s.glassIndexCursor + iCount > MAX_INDICES
    : s.opaqueIndexCursor + iCount > MAX_INDICES;

  if (needsGroup || needsPieces || needsVerts || needsIdx) {
    for (const grp of s.groups) {
      if (grp.retired) {
        continue;
      }
      retireGroupInternal(s, grp, gpu, recycledHiddenTargets, removedRigidSlots);
      s.recycledFractures++;
      const hasGroups = s.freeGroupSlots.length > 0 || s.groupHighWater < MAX_GROUPS;
      const hasPieces = pCount <= s.freePieceSlots.length + (MAX_PIECES - s.pieceHighWater);
      if (hasGroups && hasPieces && !needsVerts && !needsIdx) {
        break;
      }
      // If vertex/index pool ran out, reclaim all retired geometry when all active groups are cleared.
      if (s.opaqueAlivePieces === 0 && s.glassAlivePieces === 0) {
        s.vertexCursor = 0;
        s.opaqueIndexCursor = 0;
        s.glassIndexCursor = 0;
        break;
      }
    }
    if (
      s.vertexCursor + vCount > MAX_VERTICES ||
      (desc.translucent
        ? s.glassIndexCursor + iCount > MAX_INDICES
        : s.opaqueIndexCursor + iCount > MAX_INDICES)
    ) {
      // Full compact reset of the oldest remaining groups if still tight.
      for (const grp of s.groups) {
        if (!grp.retired) {
          retireGroupInternal(s, grp, gpu, recycledHiddenTargets, removedRigidSlots);
          s.recycledFractures++;
        }
      }
      s.vertexCursor = 0;
      s.opaqueIndexCursor = 0;
      s.glassIndexCursor = 0;
    }
  }

  // Allocate group slot.
  const groupIndex = s.freeGroupSlots.length > 0 ? s.freeGroupSlots.pop()! : s.groupHighWater++;
  const fractureId = s.nextFractureId++;

  // In GPU Compute mode, unify all building sections & models into one shared double-precision ENU
  // world frame so physics fields, inset building core boxes, and cross-section shard collisions
  // operate in one consistent metric coordinate space while keeping pure-translation anchors exact.
  const useGpuEnu = !useRigidBodyBackend(s);
  let gpuXform: RigidBodyGroupTransform | undefined;
  let gpuXformIsIdentity = true;
  let effectiveWorldMatrix = desc.worldMatrix;
  let effectiveUp: readonly [number, number, number] = desc.upLocal;
  let effectiveGroundLevel = desc.groundLevelLocal;

  if (useGpuEnu) {
    if (s.worldFrame === undefined) {
      const seedLocal: readonly [number, number, number] = [
        pkg.pieceCentroids[0]!,
        pkg.pieceCentroids[1]!,
        pkg.pieceCentroids[2]!,
      ];
      s.worldFrame = createSharedGpuWorldFrame(
        desc.worldMatrix,
        desc.upLocal,
        desc.groundLevelLocal,
        seedLocal
      );
      if (s.pendingFields.size > 0) {
        for (const pendingField of s.pendingFields.values()) {
          const resolvedField = resolveFieldToSimFrame(pendingField, s.worldFrame);
          s.gpuFields.set(resolvedField.id, { desc: resolvedField, elapsedSeconds: 0 });
        }
        s.pendingFields.clear();
        s.gpuEnvDirty = true;
      }
    }
    gpuXform = new RigidBodyGroupTransform(s.worldFrame, desc.worldMatrix);
    gpuXformIsIdentity = isIdentityMatrix4(gpuXform.localToSim);
    effectiveWorldMatrix = s.worldFrame.enuToEcef;
    effectiveUp = [0, 0, 1];
    effectiveGroundLevel = s.worldFrame.groundOffset;
  }

  // Upload group world linear transform + Cesium 65536 High/Low ECEF anchor.
  const groupData = new Float32Array(24);
  const m = effectiveWorldMatrix;
  for (let i = 0; i < 16; i++) {
    groupData[i] = m[i]!;
  }
  const tx = m[12]!;
  const ty = m[13]!;
  const tz = m[14]!;
  groupData[12] = 0;
  groupData[13] = 0;
  groupData[14] = 0;
  groupData[15] = 1;
  encodePositionHighLow(tx, ty, tz, s.tmpHigh, s.tmpLow);
  groupData[16] = s.tmpHigh[0]!;
  groupData[17] = s.tmpHigh[1]!;
  groupData[18] = s.tmpHigh[2]!;
  groupData[19] = 0;
  groupData[20] = s.tmpLow[0]!;
  groupData[21] = s.tmpLow[1]!;
  groupData[22] = s.tmpLow[2]!;
  groupData[23] = 0;
  writeMountBuffer(s, gpu.groupFrames.buffer, groupIndex * GROUP_FRAME_BYTES, groupData);

  // Group triangles into contiguous per-piece index spans so individual retired pieces can be
  // zeroed out to degenerate [0,0,0] triangles and secondary fracture preserves exact shared topology.
  const pieceIdxCounts = new Uint32Array(pCount);
  for (let i = 0; i + 2 < iCount; i += 3) {
    const a = pkg.indices[i]!;
    const localPiece = pkg.vertexMeta[a]! & 0xffff;
    if (localPiece < pCount) {
      pieceIdxCounts[localPiece] = pieceIdxCounts[localPiece]! + 3;
    }
  }
  const pieceLocalIdxOffsets = new Uint32Array(pCount);
  let groupedTotalIndices = 0;
  for (let localP = 0; localP < pCount; localP++) {
    pieceLocalIdxOffsets[localP] = groupedTotalIndices;
    groupedTotalIndices += pieceIdxCounts[localP]!;
  }
  const pieceWriteCursor = new Uint32Array(pieceLocalIdxOffsets);
  const baseVertex = s.vertexCursor;
  const baseIndexCursor = desc.translucent ? s.glassIndexCursor : s.opaqueIndexCursor;
  const shiftedIndices = new Uint32Array(groupedTotalIndices);
  const groupedLocalSrcIndices = new Uint32Array(groupedTotalIndices);
  for (let i = 0; i + 2 < iCount; i += 3) {
    const a = pkg.indices[i]!;
    const b = pkg.indices[i + 1]!;
    const c = pkg.indices[i + 2]!;
    const localPiece = pkg.vertexMeta[a]! & 0xffff;
    if (localPiece >= pCount) {
      continue;
    }
    const dst = pieceWriteCursor[localPiece]!;
    shiftedIndices[dst] = baseVertex + a;
    shiftedIndices[dst + 1] = baseVertex + b;
    shiftedIndices[dst + 2] = baseVertex + c;
    groupedLocalSrcIndices[dst] = a;
    groupedLocalSrcIndices[dst + 1] = b;
    groupedLocalSrcIndices[dst + 2] = c;
    pieceWriteCursor[localPiece] = dst + 3;
  }

  // Allocate global piece slots & write per-piece init / state / render meta / initial matrices.
  const globalPieceSlots = new Uint32Array(pCount);
  const initBuf = new ArrayBuffer(PIECE_INIT_BYTES);
  const initF32 = new Float32Array(initBuf);
  const initU32 = new Uint32Array(initBuf);

  const metaBuf = new ArrayBuffer(PIECE_META_BYTES);
  const metaF32 = new Float32Array(metaBuf);
  const metaU32 = new Uint32Array(metaBuf);

  const boundsSpanBuf = new ArrayBuffer(PIECE_BOUNDS_SPAN_BYTES);
  const boundsSpanF32 = new Float32Array(boundsSpanBuf);
  const boundsSpanU32 = new Uint32Array(boundsSpanBuf);

  const stateBuf = new Float32Array(16); // 4 x vec4f
  const matBuf = new Float32Array(12); // 3 x vec4f

  const up = effectiveUp;
  const parentPose = desc.parentPose;
  const groupPieceIndices: number[] = [];
  const localVertRemap = new Int32Array(vCount).fill(-1);
  const transformVertsToEnu = useGpuEnu && gpuXform !== undefined && !gpuXformIsIdentity;
  const xfMat = transformVertsToEnu ? gpuXform!.localToSim : undefined;
  const xfM0 = xfMat !== undefined ? xfMat[0]! : 1;
  const xfM1 = xfMat !== undefined ? xfMat[1]! : 0;
  const xfM2 = xfMat !== undefined ? xfMat[2]! : 0;
  const xfM4 = xfMat !== undefined ? xfMat[4]! : 0;
  const xfM5 = xfMat !== undefined ? xfMat[5]! : 1;
  const xfM6 = xfMat !== undefined ? xfMat[6]! : 0;
  const xfM8 = xfMat !== undefined ? xfMat[8]! : 0;
  const xfM9 = xfMat !== undefined ? xfMat[9]! : 0;
  const xfM10 = xfMat !== undefined ? xfMat[10]! : 1;
  const xfSx = transformVertsToEnu ? gpuXform!.scaleLocalToSim[0] : 1;
  const xfSy = transformVertsToEnu ? gpuXform!.scaleLocalToSim[1] : 1;
  const xfSz = transformVertsToEnu ? gpuXform!.scaleLocalToSim[2] : 1;
  const xfMaxScale = Math.max(xfSx, xfSy, xfSz);
  const resolvedMaterial: ResolvedDestructionMaterial =
    desc.resolvedMaterial?.id ?? desc.material ?? (desc.translucent ? 'glass' : 'concrete');
  const inlineMat = desc.resolvedMaterial;
  const matPreset = inlineMat === undefined ? getDestructionMaterialPreset(resolvedMaterial) : undefined;
  const matRestitution = inlineMat?.restitution ?? matPreset!.restitution;
  const matFriction = inlineMat?.friction ?? matPreset!.friction;
  const matLinearDamp = inlineMat?.linearDamping ?? matPreset!.linearDamping;
  const matAngularDamp = inlineMat?.angularDamping ?? matPreset!.angularDamping;
  const matDragScale = inlineMat?.dragScale ?? 1.0;
  const matAllowSecondary = desc.allowSecondaryFracture ?? inlineMat?.allowSecondaryFracture ?? true;
  const isThinPhysFlag =
    inlineMat !== undefined
      ? inlineMat.fractureType === 'radial' || inlineMat.fractureType === 'sheet'
      : desc.translucent;
  const matCode = materialCodeForPreset(resolvedMaterial, inlineMat?.slot);

  for (let localP = 0; localP < pCount; localP++) {
    const slot = s.freePieceSlots.length > 0 ? s.freePieceSlots.pop()! : s.pieceHighWater++;
    const generation = s.pieceGenerations[slot]!;
    globalPieceSlots[localP] = slot;
    groupPieceIndices.push(slot);

    const rawCx = pkg.pieceCentroids[localP * 3]!;
    const rawCy = pkg.pieceCentroids[localP * 3 + 1]!;
    const rawCz = pkg.pieceCentroids[localP * 3 + 2]!;
    const hxExt = pkg.pieceExtents[localP * 4]! * xfSx;
    const hyExt = pkg.pieceExtents[localP * 4 + 1]! * xfSy;
    const hzExt = pkg.pieceExtents[localP * 4 + 2]! * xfSz;
    const rad = pkg.pieceExtents[localP * 4 + 3]! * xfMaxScale;
    const rawBurstVx = pkg.pieceVelocities[localP * 4]!;
    const rawBurstVy = pkg.pieceVelocities[localP * 4 + 1]!;
    const rawBurstVz = pkg.pieceVelocities[localP * 4 + 2]!;
    const mass = pkg.pieceVelocities[localP * 4 + 3]!;
    const rawBurstWx = pkg.pieceAngularVelocities[localP * 3]!;
    const rawBurstWy = pkg.pieceAngularVelocities[localP * 3 + 1]!;
    const rawBurstWz = pkg.pieceAngularVelocities[localP * 3 + 2]!;

    let cx = rawCx;
    let cy = rawCy;
    let cz = rawCz;
    let burstVx = rawBurstVx;
    let burstVy = rawBurstVy;
    let burstVz = rawBurstVz;
    let burstWx = rawBurstWx;
    let burstWy = rawBurstWy;
    let burstWz = rawBurstWz;
    if (transformVertsToEnu && parentPose === undefined) {
      gpuXform!.localPointToSim([rawCx, rawCy, rawCz], s.tmpPosSim);
      gpuXform!.localVectorToSim([rawBurstVx, rawBurstVy, rawBurstVz], s.tmpVelSim);
      gpuXform!.localAngularToSim([rawBurstWx, rawBurstWy, rawBurstWz], s.tmpAngSim);
      cx = s.tmpPosSim[0];
      cy = s.tmpPosSim[1];
      cz = s.tmpPosSim[2];
      burstVx = s.tmpVelSim[0];
      burstVy = s.tmpVelSim[1];
      burstVz = s.tmpVelSim[2];
      burstWx = s.tmpAngSim[0];
      burstWy = s.tmpAngSim[1];
      burstWz = s.tmpAngSim[2];
    }

    // Compose initial pose/velocity: either at rest centroid or inheriting a live parent shard's rigid pose.
    let pos: readonly [number, number, number] = [cx, cy, cz];
    let vel: readonly [number, number, number] = [burstVx, burstVy, burstVz];
    let quat: readonly [number, number, number, number] = [0, 0, 0, 1];
    let angVel: readonly [number, number, number] = [burstWx, burstWy, burstWz];
    if (parentPose !== undefined) {
      const rotOffset = rotateVecByQuat(parentPose.quat, [cx, cy, cz]);
      const rotBurstV = rotateVecByQuat(parentPose.quat, [burstVx, burstVy, burstVz]);
      const rotBurstW = rotateVecByQuat(parentPose.quat, [burstWx, burstWy, burstWz]);
      // v_child = v_parent + omega_parent x r_offset + burst_vel
      const pw = parentPose.angVel;
      const wxrX = pw[1] * rotOffset[2] - pw[2] * rotOffset[1];
      const wxrY = pw[2] * rotOffset[0] - pw[0] * rotOffset[2];
      const wxrZ = pw[0] * rotOffset[1] - pw[1] * rotOffset[0];
      pos = [
        parentPose.pos[0] + rotOffset[0],
        parentPose.pos[1] + rotOffset[1],
        parentPose.pos[2] + rotOffset[2],
      ];
      vel = [
        parentPose.vel[0] + wxrX + rotBurstV[0],
        parentPose.vel[1] + wxrY + rotBurstV[1],
        parentPose.vel[2] + wxrZ + rotBurstV[2],
      ];
      quat = parentPose.quat;
      angVel = [pw[0] + rotBurstW[0], pw[1] + rotBurstW[1], pw[2] + rotBurstW[2]];
    }

    // PieceInit (96B)
    initF32[0] = cx;
    initF32[1] = cy;
    initF32[2] = cz;
    initF32[3] = mass;
    initF32[4] = hxExt;
    initF32[5] = hyExt;
    initF32[6] = hzExt;
    initF32[7] = rad;
    initF32[8] = up[0];
    initF32[9] = up[1];
    initF32[10] = up[2];
    initF32[11] = effectiveGroundLevel;
    initF32[12] = matRestitution;
    initF32[13] = matFriction;
    initF32[14] = 1.0; // gravity scale (matched to Rapier3D world gravity)
    initU32[15] = 1 | (isThinPhysFlag ? 2 : 0);
    initF32[16] = computePieceAeroDragK(hxExt, hyExt, hzExt, mass, matDragScale);
    initF32[17] = matLinearDamp;
    initF32[18] = matAngularDamp;
    initF32[19] = s.gpuSimTimeSeconds;
    initU32[20] = fractureId >>> 0;
    initU32[21] = matCode >>> 0;
    initU32[22] = 0;
    initU32[23] = 0;
    writeMountBuffer(s, gpu.pieceInit.buffer, slot * PIECE_INIT_BYTES, initBuf);

    // PieceRenderMeta (48B)
    metaU32[0] = groupIndex;
    metaU32[1] = 1; // alive
    metaU32[2] = localP;
    metaU32[3] = desc.fractureLevel;
    metaF32[4] = desc.exteriorColor[0];
    metaF32[5] = desc.exteriorColor[1];
    metaF32[6] = desc.exteriorColor[2];
    metaF32[7] = desc.exteriorColor[3];
    metaF32[8] = desc.interiorColor[0];
    metaF32[9] = desc.interiorColor[1];
    metaF32[10] = desc.interiorColor[2];
    metaF32[11] = desc.interiorColor[3];
    writeMountBuffer(s, gpu.pieceMeta.buffer, slot * PIECE_META_BYTES, metaBuf);

    // Write initial physics state into BOTH A and B slots so rollback/ping-pong never reads uninitialized zeros.
    stateBuf[0] = pos[0];
    stateBuf[1] = pos[1];
    stateBuf[2] = pos[2];
    stateBuf[3] = 0; // sleepTimer
    stateBuf[4] = vel[0];
    stateBuf[5] = vel[1];
    stateBuf[6] = vel[2];
    stateBuf[7] = 1; // physState = awake
    stateBuf[8] = quat[0];
    stateBuf[9] = quat[1];
    stateBuf[10] = quat[2];
    stateBuf[11] = quat[3];
    stateBuf[12] = angVel[0];
    stateBuf[13] = angVel[1];
    stateBuf[14] = angVel[2];
    stateBuf[15] = 0;
    for (let slotSide = 0; slotSide < 2; slotSide++) {
      writeMountBuffer(
        s,
        gpu.state.buffer,
        STATE_HEADER_BYTES + (slotSide * MAX_PIECES + slot) * STATE_PER_PIECE_BYTES,
        stateBuf
      );
    }

    // Write initial rigid matrix into BOTH mat slots so first-frame TAA motion = 0 (no pop).
    writeQuatMatrix3x4(matBuf, 0, quat, pos);
    for (let slotSide = 0; slotSide < 2; slotSide++) {
      writeMountBuffer(
        s,
        gpu.pieceMats.buffer,
        (slotSide * MAX_PIECES + slot) * MAT_PER_PIECE_BYTES,
        matBuf
      );
    }

    // Retain compact local geometry copy from this piece's true grouped triangles for secondary fracture.
    const spanOffset = pieceLocalIdxOffsets[localP]!;
    const spanCount = pieceIdxCounts[localP]!;
    const touchedSrcVerts: number[] = [];
    const localIdx = new Uint32Array(new ArrayBuffer(spanCount * 4));
    for (let k = 0; k < spanCount; k++) {
      const srcV = groupedLocalSrcIndices[spanOffset + k]!;
      let remapped = localVertRemap[srcV]!;
      if (remapped < 0) {
        remapped = touchedSrcVerts.length;
        localVertRemap[srcV] = remapped;
        touchedSrcVerts.push(srcV);
      }
      localIdx[k] = remapped;
    }
    const localPos = new Float32Array(new ArrayBuffer(touchedSrcVerts.length * 3 * 4));
    let bMinX = Infinity;
    let bMinY = Infinity;
    let bMinZ = Infinity;
    let bMaxX = -Infinity;
    let bMaxY = -Infinity;
    let bMaxZ = -Infinity;
    for (let k = 0; k < touchedSrcVerts.length; k++) {
      const srcV = touchedSrcVerts[k]!;
      const px = pkg.positions[srcV * 3]!;
      const py = pkg.positions[srcV * 3 + 1]!;
      const pz = pkg.positions[srcV * 3 + 2]!;
      let vx: number;
      let vy: number;
      let vz: number;
      if (transformVertsToEnu) {
        vx = xfM0 * px + xfM4 * py + xfM8 * pz;
        vy = xfM1 * px + xfM5 * py + xfM9 * pz;
        vz = xfM2 * px + xfM6 * py + xfM10 * pz;
      } else {
        vx = px;
        vy = py;
        vz = pz;
      }
      localPos[k * 3] = vx;
      localPos[k * 3 + 1] = vy;
      localPos[k * 3 + 2] = vz;
      if (vx < bMinX) {
        bMinX = vx;
      }
      if (vy < bMinY) {
        bMinY = vy;
      }
      if (vz < bMinZ) {
        bMinZ = vz;
      }
      if (vx > bMaxX) {
        bMaxX = vx;
      }
      if (vy > bMaxY) {
        bMaxY = vy;
      }
      if (vz > bMaxZ) {
        bMaxZ = vz;
      }
      localVertRemap[srcV] = -1;
    }
    if (!Number.isFinite(bMinX)) {
      bMinX = -hxExt;
      bMinY = -hyExt;
      bMinZ = -hzExt;
      bMaxX = hxExt;
      bMaxY = hyExt;
      bMaxZ = hzExt;
    }
    boundsSpanF32[0] = bMinX;
    boundsSpanF32[1] = bMinY;
    boundsSpanF32[2] = bMinZ;
    boundsSpanU32[3] = (baseIndexCursor + spanOffset) >>> 0;
    boundsSpanF32[4] = bMaxX;
    boundsSpanF32[5] = bMaxY;
    boundsSpanF32[6] = bMaxZ;
    boundsSpanU32[7] = ((spanCount & 0x7fffffff) | (desc.translucent ? 0x80000000 : 0)) >>> 0;
    writeMountBuffer(s, gpu.pieceBoundsSpan.buffer, slot * PIECE_BOUNDS_SPAN_BYTES, boundsSpanBuf);

    // Mark arrivalSec = -1 so the very first render encode anchors launch time cleanly to the
    // live monotonic clock instead of inheriting a stale timestamp from an earlier idle period.
    const pieceBornAtMs = performance.now();
    const pieceRec: PieceCpuRecord = {
      globalPieceIndex: slot,
      generation,
      fractureId,
      groupIndex,
      localPieceId: localP,
      fractureLevel: desc.fractureLevel,
      translucent: desc.translucent,
      material: resolvedMaterial,
      ...(inlineMat === undefined ? {} : { resolvedMaterial: inlineMat }),
      allowSecondaryFracture: matAllowSecondary,
      bornAtMs: pieceBornAtMs,
      indexStart: baseIndexCursor + spanOffset,
      indexCount: spanCount,
      alive: true,
      localPositions: localPos,
      localIndices: localIdx,
      centroidLocal: [cx, cy, cz],
      extents: [hxExt, hyExt, hzExt, rad],
      initVel: [burstVx, burstVy, burstVz],
      initAngVel: [burstWx, burstWy, burstWz],
      mass,
      upLocal: [up[0], up[1], up[2]],
      groundLevelLocal: effectiveGroundLevel,
      gravityScale: 1.0,
      livePos: [pos[0], pos[1], pos[2]],
      liveQuat: [quat[0], quat[1], quat[2], quat[3]],
      liveVel: [vel[0], vel[1], vel[2]],
      liveAngVel: [angVel[0], angVel[1], angVel[2]],
      interpStartPos: [pos[0], pos[1], pos[2]],
      interpStartQuat: [quat[0], quat[1], quat[2], quat[3]],
      interpSpanSec: 0,
      interpArrivalSec: -1,
      sleeping: false,
    };
    s.pieces.set(slot, pieceRec);

    // Stage initial GPU pose anchor transactionally so high-refresh GPU interpolation begins smoothly
    // on frame 1 even before the first asynchronous Rapier3D WASM step returns.
    const anchorBuf = new ArrayBuffer(POSE_ANCHOR_BYTES);
    const anchorF32 = new Float32Array(anchorBuf);
    const anchorU32 = new Uint32Array(anchorBuf);
    writePoseAnchorRecord(anchorF32, anchorU32, 0, pieceRec);
    writeMountBuffer(s, gpu.poseAnchors.buffer, slot * POSE_ANCHOR_BYTES, anchorBuf);
    if (useRigidBodyBackend(s)) {
      const { f32, u32 } = ensureCpuPoseAnchors(s);
      writePoseAnchorRecord(f32, u32, slot * POSE_ANCHOR_FLOATS, pieceRec);
    }
  }

  // Interleave & upload vertices (32B/vertex: posLocal 12B, normLocal 12B, [globalPieceIdx, surfaceKind] 8B).
  const vertBytes = new ArrayBuffer(vCount * VERTEX_STRIDE_BYTES);
  const vertF32 = new Float32Array(vertBytes);
  const vertU32 = new Uint32Array(vertBytes);
  for (let v = 0; v < vCount; v++) {
    const fBase = v * 8;
    const px = pkg.positions[v * 3]!;
    const py = pkg.positions[v * 3 + 1]!;
    const pz = pkg.positions[v * 3 + 2]!;
    const nx = pkg.normals[v * 3]!;
    const ny = pkg.normals[v * 3 + 1]!;
    const nz = pkg.normals[v * 3 + 2]!;
    if (transformVertsToEnu) {
      vertF32[fBase] = xfM0 * px + xfM4 * py + xfM8 * pz;
      vertF32[fBase + 1] = xfM1 * px + xfM5 * py + xfM9 * pz;
      vertF32[fBase + 2] = xfM2 * px + xfM6 * py + xfM10 * pz;
      gpuXform!.localAngularToSim([nx, ny, nz], s.tmpAngSim);
      const nLen = Math.hypot(s.tmpAngSim[0], s.tmpAngSim[1], s.tmpAngSim[2]);
      if (nLen > 1e-6) {
        const invN = 1 / nLen;
        vertF32[fBase + 3] = s.tmpAngSim[0] * invN;
        vertF32[fBase + 4] = s.tmpAngSim[1] * invN;
        vertF32[fBase + 5] = s.tmpAngSim[2] * invN;
      } else {
        vertF32[fBase + 3] = 0;
        vertF32[fBase + 4] = 0;
        vertF32[fBase + 5] = 1;
      }
    } else {
      vertF32[fBase] = px;
      vertF32[fBase + 1] = py;
      vertF32[fBase + 2] = pz;
      vertF32[fBase + 3] = nx;
      vertF32[fBase + 4] = ny;
      vertF32[fBase + 5] = nz;
    }
    const packed = pkg.vertexMeta[v]!;
    const localP = packed & 0xffff;
    const surfaceKind = (packed >>> 16) & 1;
    vertU32[fBase + 6] = globalPieceSlots[localP]!;
    vertU32[fBase + 7] = surfaceKind;
  }
  writeMountBuffer(s, gpu.vertex.buffer, baseVertex * VERTEX_STRIDE_BYTES, vertBytes);
  s.vertexCursor += vCount;

  // Upload per-piece contiguous offset triangle indices into either the opaque or glass index pool.
  if (desc.translucent) {
    if (groupedTotalIndices > 0) {
      writeMountBuffer(s, gpu.glassIndex.buffer, s.glassIndexCursor * 4, shiftedIndices);
    }
    s.glassIndexCursor += groupedTotalIndices;
    s.glassAlivePieces += pCount;
  } else {
    if (groupedTotalIndices > 0) {
      writeMountBuffer(s, gpu.opaqueIndex.buffer, s.opaqueIndexCursor * 4, shiftedIndices);
    }
    s.opaqueIndexCursor += groupedTotalIndices;
    s.opaqueAlivePieces += pCount;
  }

  // Atomically retire the original parent piece AFTER child slots and buffers are mounted,
  // zeroing its old GPU index span and detaching it from its owning group.
  if (parentPiece !== undefined && parentPiece.alive) {
    removedRigidSlots.push(parentPiece.globalPieceIndex);
    retirePieceInternal(s, parentPiece.globalPieceIndex, gpu, true);
  }

  s.groups.push({
    fractureId,
    groupIndex,
    modelId: desc.modelId,
    hitKind: desc.hitKind,
    ...(desc.hiddenTarget === undefined ? {} : { hiddenTarget: desc.hiddenTarget }),
    ...(desc.featureId === undefined ? {} : { featureId: desc.featureId }),
    ...(desc.sourceMesh === undefined ? {} : { sourceMesh: desc.sourceMesh }),
    ...(desc.sourcePrimitive === undefined ? {} : { sourcePrimitive: desc.sourcePrimitive }),
    ...(desc.component === undefined ? {} : { component: desc.component }),
    ...(desc.geometry === undefined ? {} : { geometry: desc.geometry }),
    translucent: desc.translucent,
    material: resolvedMaterial,
    ...(inlineMat === undefined ? {} : { resolvedMaterial: inlineMat }),
    allowSecondaryFracture: matAllowSecondary,
    exteriorColor: desc.exteriorColor,
    interiorColor: desc.interiorColor,
    worldMatrix: Matrix4.clone(effectiveWorldMatrix),
    upLocal: effectiveUp,
    groundLevelLocal: effectiveGroundLevel,
    gravity: desc.gravity,
    pieceIndices: groupPieceIndices,
    retired: false,
  });

  // Wake physics simulation cleanly while preserving any explicit world-level gravity override
  // and keeping the monotonic frame clock unbroken when already active (no time-ratio drift during
  // continuous multi-wave tornado facade stripping).
  const wasActive = s.sleepState === 'active';
  s.gravity = s.gravityOverride ?? desc.gravity;
  s.wakeRevision = (s.wakeRevision + 1) >>> 0;
  s.sleepState = 'active';
  s.consecutiveZeroReads = 0;
  s.activePhysicsPieces = s.opaqueAlivePieces + s.glassAlivePieces;
  if (!wasActive) {
    s.lastEncodeTimeMs = undefined;
    s.rigidBodyLastEncodeMs = undefined;
  }

  if (s.capturingMount !== undefined) {
    for (let i = 0; i < groupPieceIndices.length; i++) {
      s.capturingMount.rbAddedSlots.push(groupPieceIndices[i]!);
    }
    for (let i = 0; i < removedRigidSlots.length; i++) {
      s.capturingMount.rbRemovedSlots.push(removedRigidSlots[i]!);
    }
  } else if (useRigidBodyBackend(s)) {
    syncMountedRigidBodies(s, groupPieceIndices, removedRigidSlots);
  } else {
    notifyGpuWorldFrameIfReady(s);
  }

  return {
    fractureId,
    pieceCount: pCount,
    triangleCount: groupedTotalIndices / 3,
    recycledHiddenTargets,
  };
}

/** Clear all fractures (or those owned by one modelId) and return parent targets to unhide. */
export function clearFracturePool(
  s: FractureRuntimeState,
  modelId?: number
): readonly NormalizedModelStyleTarget[] {
  const restored: NormalizedModelStyleTarget[] = [];
  const removedRigidSlots: number[] = [];
  const gpu = s.gpu;
  for (const grp of s.groups) {
    if (grp.retired) {
      continue;
    }
    if (modelId !== undefined && grp.modelId !== modelId) {
      continue;
    }
    if (gpu !== undefined) {
      retireGroupInternal(s, grp, gpu, restored, removedRigidSlots);
    } else {
      grp.retired = true;
      if (grp.hiddenTarget !== undefined) {
        restored.push(grp.hiddenTarget);
      }
      for (const slot of grp.pieceIndices) {
        removedRigidSlots.push(slot);
      }
    }
  }
  if (s.opaqueAlivePieces === 0 && s.glassAlivePieces === 0) {
    s.impactReadbackEpoch = (s.impactReadbackEpoch + 1) >>> 0;
    s.groups.length = 0;
    s.freeGroupSlots.length = 0;
    s.groupHighWater = 0;
    s.pieces.clear();
    s.freePieceSlots.length = 0;
    s.pieceHighWater = 0;
    s.vertexCursor = 0;
    s.opaqueIndexCursor = 0;
    s.glassIndexCursor = 0;
    s.sleepState = 'idle';
    s.activePhysicsPieces = 0;
    s.consecutiveZeroReads = 0;
    s.accumulatorSeconds = 0;
    s.lastEncodeTimeMs = undefined;
    s.stateReadSlot = 0;
    s.matCurrSlot = 0;
    s.simulationTick = 0;
    s.pendingCommit = undefined;
    s.wakeRevision = (s.wakeRevision + 1) >>> 0;
    s.worldFrame = undefined;
    s.worldFrameNotified = false;
    s.gpuSimTimeSeconds = 0;
    s.gpuHasPrevGrid = false;
    s.gpuTotalImpacts = 0;
    s.gpuFields.clear();
    s.gpuStaticBoxes = [];
    s.gpuEnvDirty = true;
    s.interpEpochMs = undefined;
    s.interpLastNowSec = 0;
    s.rigidBodyUploadSerial = 0;
    s.rigidBodyCommittedUploadSerial = 0;
    s.rigidBodyPendingAlign = false;
    s.rigidBodyLastTick = 0;
    s.rigidBodyImpacts = 0;
    s.rigidBodyLastStepMs = 0;
    s.rigidBodyAccumSeconds = 0;
    s.rigidBodyLastEncodeMs = undefined;
    s.pendingFields.clear();
    s.rigidBody?.reset();
    while (s.stagedMounts.length !== 0) {
      finishMount(s, s.stagedMounts[s.stagedMounts.length - 1]!);
    }
    rejectPendingPoseReads(s, 'Fracture runtime cleared.');
    releaseFractureGpuPool(s);
  } else if (removedRigidSlots.length > 0 && useRigidBodyBackend(s)) {
    s.rigidBody!.removeBodies(removedRigidSlots);
  }
  return restored;
}
