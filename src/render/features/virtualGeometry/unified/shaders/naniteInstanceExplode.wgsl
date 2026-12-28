// Pure-GPU compute explode for shared-mesh (FeatureScope::Instance) Nanite instances.
// Matches naniteFeatureTransformCompute.wgsl (radial/layered/spiral + pcgHash + spin + scale)
// while writing exact exploded poses directly into instanceCulls, instances, and linearCols
// right before NaniteTransformUpdater (0 per-frame CPU overhead, exact Frustum/HZB/TAA).

struct InstanceExplodeUniform {
  // x: instanceCount, y: baseTransformSlot, z: explodeMode (0=radial, 1=layered, 2=spiral), w: tileSeed
  dispatchInfo: vec4u,
  // x: progress [0..1], y: radiusMeters, z: spinRadians, w: targetScale
  explode0: vec4f,
  // xyz: tileOriginMinusExplodeOriginWorld, w: layerHeightScale
  originDeltaScale: vec4f,
  // xyz: upWorld, w: reserved
  upWorldPad: vec4f,
}

@group(0) @binding(0) var<uniform> uExplode: InstanceExplodeUniform;
// Per-instance 7 x vec4f (112 B):
//   [0]: baseAnchorHigh.xyz, bitcast<f32>(instanceId)
//   [1]: baseAnchorLow.xyz, baseMaxScale
//   [2]: baseCol0.xyz, baseMinScale
//   [3]: baseCol1.xyz, bitcast<f32>(featureSeed)
//   [4]: baseCol2.xyz, 0
//   [5]: groupCenterMinusTileOrigin.xyz, 0
//   [6]: baseAnchorMinusGroupCenter.xyz, 0
@group(0) @binding(1) var<storage, read> baseInstData: array<vec4f>;
// Per-instance active cull index (0xffffffffu when currently hidden).
@group(0) @binding(2) var<storage, read> activeIndices: array<u32>;
@group(0) @binding(3) var<storage, read_write> dstInstanceCulls: array<u32>;
@group(0) @binding(4) var<storage, read_write> dstInstances: array<u32>;
@group(0) @binding(5) var<storage, read_write> dstLinearCols: array<vec4f>;

// pcgHash / hashVec3Signed and axisAngleMat3 are prepended from render/gpu/shaderLibrary/{pcgHash,featureTransformMath}.wgsl.

@compute @workgroup_size(64)
fn computeInstancedExplode(@builtin(global_invocation_id) gid: vec3u) {
  let idx = gid.x;
  let instCount = uExplode.dispatchInfo.x;
  if (idx >= instCount) {
    return;
  }

  let baseOff = idx * 7u;
  let w0 = baseInstData[baseOff];
  let w1 = baseInstData[baseOff + 1u];
  let w2 = baseInstData[baseOff + 2u];
  let w3 = baseInstData[baseOff + 3u];
  let w4 = baseInstData[baseOff + 4u];
  let w5 = baseInstData[baseOff + 5u];
  let w6 = baseInstData[baseOff + 6u];

  let instanceId = bitcast<u32>(w0.w);
  let baseAnchorHigh = w0.xyz;
  let baseAnchorLow = w1.xyz;
  let baseMaxScale = w1.w;
  let baseCol0 = w2.xyz;
  let baseMinScale = w2.w;
  let baseCol1 = w3.xyz;
  let featureSeed = bitcast<u32>(w3.w);
  let baseCol2 = w4.xyz;
  let pivotRelTile = w5.xyz;
  let anchorMinusPivot = w6.xyz;

  let tSlot = uExplode.dispatchInfo.y + idx;
  let explodeMode = uExplode.dispatchInfo.z;
  let tileSeed = uExplode.dispatchInfo.w;
  let progress = uExplode.explode0.x;
  let radius = uExplode.explode0.y;
  let upWorld = uExplode.upWorldPad.xyz;
  let layerScale = max(uExplode.originDeltaScale.w, 1.0);

  var deltaAnchor = vec3f(0.0);
  var newCol0 = baseCol0;
  var newCol1 = baseCol1;
  var newCol2 = baseCol2;
  var scaleFactor = 1.0;

  if (progress > 1e-5) {
    let h = hashVec3Signed(featureSeed ^ (tileSeed * 2654435761u));
    let relPos = uExplode.originDeltaScale.xyz + pivotRelTile;
    let relHeight = dot(relPos, upWorld);
    let relHoriz = relPos - upWorld * relHeight;
    let horizLen = length(relHoriz);
    let relLen = length(relPos);
    let fallbackAxis = select(vec3f(0.0, 1.0, 0.0), vec3f(1.0, 0.0, 0.0), abs(upWorld.x) < 0.9);
    let fallbackH = normalize(cross(upWorld, fallbackAxis));

    var dispWorld = vec3f(0.0);
    let spinAxis = normalize(h + vec3f(0.001, 0.002, 0.003));
    var spinAngle = progress * uExplode.explode0.z * (0.45 + 0.55 * abs(h.z));

    if (explodeMode == 0u) {
      let dirRaw = relPos + h * (layerScale * 0.05);
      let dir = select(normalize(dirRaw), spinAxis, length(dirRaw) < 1e-4);
      let shellNorm = clamp(relLen / (layerScale * 1.15), 0.0, 1.0);
      let shellWeight = 0.25 + 1.15 * shellNorm * shellNorm + abs(h.x) * 0.35;
      dispWorld = dir * (progress * radius * shellWeight);
    } else if (explodeMode == 1u) {
      let hDirRaw = relHoriz + (h - upWorld * dot(h, upWorld)) * (layerScale * 0.015);
      let hDir = select(normalize(hDirRaw), fallbackH, length(hDirRaw) < 1e-4);
      let radialNorm = clamp(horizLen / (layerScale * 0.22), 0.0, 1.0);
      let radialWeight = 0.15 + 1.25 * radialNorm * radialNorm + abs(h.x) * 0.22;
      let verticalDisp = upWorld * ((relHeight / (layerScale * 0.75)) * progress * radius * 1.1);
      dispWorld = hDir * (progress * radius * 0.95 * radialWeight) + verticalDisp;
    } else {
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
      if (uExplode.explode0.z < 1e-4) {
        spinAngle = progress * 6.2831853 * (0.45 + 0.55 * abs(h.z));
      }
    }

    scaleFactor = mix(1.0, uExplode.explode0.w, progress);
    let rotMat = axisAngleMat3(spinAxis, spinAngle);
    newCol0 = rotMat * (baseCol0 * scaleFactor);
    newCol1 = rotMat * (baseCol1 * scaleFactor);
    newCol2 = rotMat * (baseCol2 * scaleFactor);
    deltaAnchor = dispWorld + (rotMat * (anchorMinusPivot * scaleFactor) - anchorMinusPivot);
  }

  // Keep ECEF High untouched and fold small explosion delta into Low (~3.8 um precision in f32).
  let newLow = baseAnchorLow + deltaAnchor;

  // 1. Write dedicated linear 3x3 columns for NaniteTransformUpdater.
  let linBase = tSlot * 3u;
  dstLinearCols[linBase] = vec4f(newCol0, 0.0);
  dstLinearCols[linBase + 1u] = vec4f(newCol1, 0.0);
  dstLinearCols[linBase + 2u] = vec4f(newCol2, 0.0);

  // 2. Write raster instance record (anchorHigh/Low + transformSlot).
  let instBase = instanceId * 16u;
  dstInstances[instBase + 4u] = bitcast<u32>(baseAnchorHigh.x);
  dstInstances[instBase + 5u] = bitcast<u32>(baseAnchorHigh.y);
  dstInstances[instBase + 6u] = bitcast<u32>(baseAnchorHigh.z);
  dstInstances[instBase + 8u] = bitcast<u32>(newLow.x);
  dstInstances[instBase + 9u] = bitcast<u32>(newLow.y);
  dstInstances[instBase + 10u] = bitcast<u32>(newLow.z);
  dstInstances[instBase + 12u] = tSlot;

  // 3. Write active cull record (exact Frustum + Two-Pass HZB bounds) if visible.
  let activeIdx = activeIndices[idx];
  if (activeIdx != 0xffffffffu) {
    let cBase = activeIdx * 24u;
    dstInstanceCulls[cBase] = bitcast<u32>(baseAnchorHigh.x);
    dstInstanceCulls[cBase + 1u] = bitcast<u32>(baseAnchorHigh.y);
    dstInstanceCulls[cBase + 2u] = bitcast<u32>(baseAnchorHigh.z);
    dstInstanceCulls[cBase + 3u] = bitcast<u32>(baseMaxScale * scaleFactor);
    dstInstanceCulls[cBase + 4u] = bitcast<u32>(newLow.x);
    dstInstanceCulls[cBase + 5u] = bitcast<u32>(newLow.y);
    dstInstanceCulls[cBase + 6u] = bitcast<u32>(newLow.z);
    dstInstanceCulls[cBase + 7u] = bitcast<u32>(baseMinScale * scaleFactor);
    dstInstanceCulls[cBase + 8u] = bitcast<u32>(newCol0.x);
    dstInstanceCulls[cBase + 9u] = bitcast<u32>(newCol0.y);
    dstInstanceCulls[cBase + 10u] = bitcast<u32>(newCol0.z);
    dstInstanceCulls[cBase + 12u] = bitcast<u32>(newCol1.x);
    dstInstanceCulls[cBase + 13u] = bitcast<u32>(newCol1.y);
    dstInstanceCulls[cBase + 14u] = bitcast<u32>(newCol1.z);
    dstInstanceCulls[cBase + 16u] = bitcast<u32>(newCol2.x);
    dstInstanceCulls[cBase + 17u] = bitcast<u32>(newCol2.y);
    dstInstanceCulls[cBase + 18u] = bitcast<u32>(newCol2.z);
    dstInstanceCulls[cBase + 21u] = tSlot;
  }
}
