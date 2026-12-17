// Pure-GPU per-feature 3x4 affine matrix computation for radial/layered/spiral explode + manual overrides.
struct FeatureTransformParams {
  // x: localCount, y: headerWordOffset, z: transformTableWordOffset,
  // w: flags (bit0: writeParity, bit1: prevValid, bit2: writeBothParities, bit3: explodeEnabled, bits4..5: mode 0/1/2)
  info: vec4u,
  // x: progress [0..1], y: radiusMeters, z: spinRadians, w: targetScale
  explode0: vec4f,
  // x: tileSeed, y: hasManualTable (0/1), z: compCount, w: hasBounds (0/1)
  counts: vec4u,
  // xyz: fallbackOriginOffset, w: layerHeightScale
  explode1: vec4f,
}

@group(0) @binding(0) var<uniform> tp: FeatureTransformParams;
// Per-feature 8 words: [minX..maxZ ordered u32, repCompIndex, validFlag]
@group(0) @binding(1) var<storage, read> featureBounds: array<u32>;
// Per-component 8 vec4f (128B):
//   [0]: anchorMinusOriginWorld.xyz, 0
//   [1]: upWorld.xyz, 0
//   [2..4]: instance linear 3x3 columns M_col0, M_col1, M_col2
//   [5..7]: inverse linear 3x3 rows invM_row0, invM_row1, invM_row2
@group(0) @binding(2) var<storage, read> compFrames: array<vec4f>;
// Layout: [0..localCount-1] = manualRecordWordOffset (0 = none); records = 16 words:
//   [0]=kind (0=matrix, 1=trs), [1]=flags (bit0=hasPivot), [2]=0, [3]=0, [4..15]=12 floats
@group(0) @binding(3) var<storage, read> manualOverrides: array<u32>;
@group(0) @binding(4) var<storage, read_write> featureStyleArena: array<u32>;

// pcgHash/hashVec3Signed and _mz_Affine3x4/mzOrderedU32ToFloat/axisAngleMat3/eulerXyzMat3/_mz_*Affine
// are prepended from render/gpu/shaderLibrary/{pcgHash,featureTransformMath}.wgsl.

fn writeAffineSlot(wordOffset: u32, m: _mz_Affine3x4) {
  featureStyleArena[wordOffset] = bitcast<u32>(m.r0.x);
  featureStyleArena[wordOffset + 1u] = bitcast<u32>(m.r0.y);
  featureStyleArena[wordOffset + 2u] = bitcast<u32>(m.r0.z);
  featureStyleArena[wordOffset + 3u] = bitcast<u32>(m.r0.w);
  featureStyleArena[wordOffset + 4u] = bitcast<u32>(m.r1.x);
  featureStyleArena[wordOffset + 5u] = bitcast<u32>(m.r1.y);
  featureStyleArena[wordOffset + 6u] = bitcast<u32>(m.r1.z);
  featureStyleArena[wordOffset + 7u] = bitcast<u32>(m.r1.w);
  featureStyleArena[wordOffset + 8u] = bitcast<u32>(m.r2.x);
  featureStyleArena[wordOffset + 9u] = bitcast<u32>(m.r2.y);
  featureStyleArena[wordOffset + 10u] = bitcast<u32>(m.r2.z);
  featureStyleArena[wordOffset + 11u] = bitcast<u32>(m.r2.w);
}

@compute @workgroup_size(64)
fn computeFeatureTransforms(@builtin(global_invocation_id) gid: vec3u) {
  let localId = gid.x;
  let localCount = tp.info.x;
  if (localId >= localCount) {
    return;
  }
  let flags = tp.info.w;
  let writeParity = flags & 1u;
  let prevValid = (flags >> 1u) & 1u;
  let writeBoth = (flags & 4u) != 0u;
  let explodeEnabled = (flags & 8u) != 0u;
  let explodeMode = (flags >> 4u) & 3u;

  if (localId == 0u) {
    // bit0: activeParity, bit1: prevValid, bit2: prevSameAsCurr (allows shaders to skip loading prev matrix on static frames)
    featureStyleArena[tp.info.z] = writeParity | (prevValid << 1u) | select(0u, 4u, writeBoth);
    featureStyleArena[tp.info.z + 1u] = localCount;
  }

  // 1. Read GPU-reduced local centroid & representative component world/local 3x3 frame.
  var pivotLocal = vec3f(0.0);
  var anchorMinusOrigin = tp.explode1.xyz;
  var upWorld = vec3f(0.0, 0.0, 1.0);
  var mMat = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0));
  var invM = mat3x3f(vec3f(1.0, 0.0, 0.0), vec3f(0.0, 1.0, 0.0), vec3f(0.0, 0.0, 1.0));
  var repComp = 0u;
  var hasCompFrame = tp.counts.z > 0u;
  if (tp.counts.w != 0u) {
    let bBase = localId * 8u;
    if (featureBounds[bBase + 7u] != 0u) {
      let bMin = vec3f(
        mzOrderedU32ToFloat(featureBounds[bBase]),
        mzOrderedU32ToFloat(featureBounds[bBase + 1u]),
        mzOrderedU32ToFloat(featureBounds[bBase + 2u])
      );
      let bMax = vec3f(
        mzOrderedU32ToFloat(featureBounds[bBase + 3u]),
        mzOrderedU32ToFloat(featureBounds[bBase + 4u]),
        mzOrderedU32ToFloat(featureBounds[bBase + 5u])
      );
      pivotLocal = 0.5 * (bMin + bMax);
      let candidateComp = featureBounds[bBase + 6u];
      if (candidateComp < tp.counts.z) {
        repComp = candidateComp;
      }
    }
  }
  if (hasCompFrame) {
    let fBase = repComp * 8u;
    anchorMinusOrigin = compFrames[fBase].xyz;
    upWorld = compFrames[fBase + 1u].xyz;
    mMat = mat3x3f(compFrames[fBase + 2u].xyz, compFrames[fBase + 3u].xyz, compFrames[fBase + 4u].xyz);
    let ir0 = compFrames[fBase + 5u].xyz;
    let ir1 = compFrames[fBase + 6u].xyz;
    let ir2 = compFrames[fBase + 7u].xyz;
    invM = mat3x3f(
      vec3f(ir0.x, ir1.x, ir2.x),
      vec3f(ir0.y, ir1.y, ir2.y),
      vec3f(ir0.z, ir1.z, ir2.z)
    );
  }

  // 2. Compute GPU explode affine matrix in world meters, then conjugate back to local space via invM.
  var mFinal = _mz_identityAffine();
  let progress = tp.explode0.x;
  let radius = tp.explode0.y;
  if (explodeEnabled && progress > 1e-5) {
    let h = hashVec3Signed((localId + 1u) ^ (tp.counts.x * 2654435761u));
    let relPos = anchorMinusOrigin + mMat * pivotLocal;
    let relHeight = dot(relPos, upWorld);
    let relHoriz = relPos - upWorld * relHeight;
    let horizLen = length(relHoriz);
    let relLen = length(relPos);
    let layerScale = max(tp.explode1.w, 1.0);
    let fallbackAxis = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(upWorld.x) < 0.9);
    let fallbackH = normalize(cross(upWorld, fallbackAxis));

    var dispWorld = vec3f(0.0);
    var spinAxis = normalize(h + vec3f(0.001, 0.002, 0.003));
    var spinAngle = progress * tp.explode0.z * (0.45 + 0.55 * abs(h.z));

    if (explodeMode == 0u) {
      // Radial spherical explosion outward from shared ECEF center with shell stratification
      let dirRaw = relPos + h * (layerScale * 0.05);
      let dir = select(normalize(dirRaw), normalize(spinAxis), length(dirRaw) < 1e-4);
      let shellNorm = clamp(relLen / (layerScale * 1.15), 0.0, 1.0);
      let shellWeight = 0.25 + 1.15 * shellNorm * shellNorm + abs(h.x) * 0.35;
      dispWorld = dir * (progress * radius * shellWeight);
    } else if (explodeMode == 1u) {
      // Architectural layered explosion: crisp horizontal shell peeling + amplified floor separation
      let hDirRaw = relHoriz + (h - upWorld * dot(h, upWorld)) * (layerScale * 0.015);
      let hDir = select(normalize(hDirRaw), fallbackH, length(hDirRaw) < 1e-4);
      let radialNorm = clamp(horizLen / (layerScale * 0.22), 0.0, 1.0);
      let radialWeight = 0.15 + 1.25 * radialNorm * radialNorm + abs(h.x) * 0.22;
      let verticalDisp = upWorld * ((relHeight / (layerScale * 0.75)) * progress * radius * 1.1);
      dispWorld = hDir * (progress * radius * 0.95 * radialWeight) + verticalDisp;
    } else {
      // Spiral vortex explosion + strong per-feature self-rotation around own GPU centroid
      let hDirRaw = relHoriz + (h - upWorld * dot(h, upWorld)) * (layerScale * 0.02);
      let hDir = select(normalize(hDirRaw), fallbackH, length(hDirRaw) < 1e-4);
      let tang = normalize(cross(upWorld, hDir) + vec3f(1e-5, 0.0, 0.0));
      let heightPhase = (relHeight / layerScale) * 1.6;
      let twist = progress * (2.2 + heightPhase) * (0.65 + 0.35 * abs(h.y));
      let radialNorm = clamp(horizLen / (layerScale * 0.22), 0.0, 1.0);
      let radialW = 0.25 + 1.1 * radialNorm + abs(h.x) * 0.3;
      let swirlDir = normalize(hDir * cos(twist) + tang * sin(twist));
      let vertDisp = upWorld * ((relHeight / layerScale) * progress * radius * 0.65 + h.z * progress * radius * 0.25);
      dispWorld = swirlDir * (progress * radius * 1.05 * radialW) + vertDisp;
      if (tp.explode0.z < 1e-4) {
        spinAngle = progress * 6.2831853 * (0.45 + 0.55 * abs(h.z));
      }
    }

    let s = mix(1.0, tp.explode0.w, progress);
    let rotWorld = axisAngleMat3(spinAxis, spinAngle);
    let dispLocal = invM * dispWorld;
    // Exact world-space rigid spin + uniform scale conjugated into local space: invM * (s * rotWorld) * M.
    let linearLocal = (invM * rotWorld * mMat) * s;
    let r0 = vec3f(linearLocal[0].x, linearLocal[1].x, linearLocal[2].x);
    let r1 = vec3f(linearLocal[0].y, linearLocal[1].y, linearLocal[2].y);
    let r2 = vec3f(linearLocal[0].z, linearLocal[1].z, linearLocal[2].z);
    let tLocal = dispLocal + pivotLocal - vec3f(dot(r0, pivotLocal), dot(r1, pivotLocal), dot(r2, pivotLocal));
    mFinal = _mz_Affine3x4(vec4f(r0, tLocal.x), vec4f(r1, tLocal.y), vec4f(r2, tLocal.z));
  }

  // 3. Optional per-feature explicit manual override (matrix or TRS around GPU centroid), composed on GPU.
  if (tp.counts.y != 0u) {
    let recOff = manualOverrides[localId];
    if (recOff != 0u) {
      let kind = manualOverrides[recOff];
      let mFlags = manualOverrides[recOff + 1u];
      var mManual = _mz_identityAffine();
      if (kind == 0u) {
        mManual = _mz_Affine3x4(
          vec4f(
            bitcast<f32>(manualOverrides[recOff + 4u]),
            bitcast<f32>(manualOverrides[recOff + 5u]),
            bitcast<f32>(manualOverrides[recOff + 6u]),
            bitcast<f32>(manualOverrides[recOff + 7u])
          ),
          vec4f(
            bitcast<f32>(manualOverrides[recOff + 8u]),
            bitcast<f32>(manualOverrides[recOff + 9u]),
            bitcast<f32>(manualOverrides[recOff + 10u]),
            bitcast<f32>(manualOverrides[recOff + 11u])
          ),
          vec4f(
            bitcast<f32>(manualOverrides[recOff + 12u]),
            bitcast<f32>(manualOverrides[recOff + 13u]),
            bitcast<f32>(manualOverrides[recOff + 14u]),
            bitcast<f32>(manualOverrides[recOff + 15u])
          )
        );
      } else {
        let tr = vec3f(
          bitcast<f32>(manualOverrides[recOff + 4u]),
          bitcast<f32>(manualOverrides[recOff + 5u]),
          bitcast<f32>(manualOverrides[recOff + 6u])
        );
        let rot = vec3f(
          bitcast<f32>(manualOverrides[recOff + 7u]),
          bitcast<f32>(manualOverrides[recOff + 8u]),
          bitcast<f32>(manualOverrides[recOff + 9u])
        );
        let sc = vec3f(
          bitcast<f32>(manualOverrides[recOff + 10u]),
          bitcast<f32>(manualOverrides[recOff + 11u]),
          bitcast<f32>(manualOverrides[recOff + 12u])
        );
        var mp = pivotLocal;
        if ((mFlags & 1u) != 0u) {
          mp = vec3f(
            bitcast<f32>(manualOverrides[recOff + 13u]),
            bitcast<f32>(manualOverrides[recOff + 14u]),
            bitcast<f32>(manualOverrides[recOff + 15u])
          );
        }
        mManual = _mz_buildPivotAffine(eulerXyzMat3(rot), sc, tr, mp);
      }
      mFinal = _mz_mulAffine(mFinal, mManual);
    }
  }

  let baseSlot = tp.info.z + 4u + localId * 24u;
  if (writeBoth) {
    writeAffineSlot(baseSlot, mFinal);
    writeAffineSlot(baseSlot + 12u, mFinal);
  } else {
    writeAffineSlot(baseSlot + writeParity * 12u, mFinal);
  }
}
