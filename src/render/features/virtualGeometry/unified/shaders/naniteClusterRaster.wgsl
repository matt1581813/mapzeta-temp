// Unified Nanite cluster vertex puller for compact bit-packed/f32 + UE5.9 native strip chunks.
// Prepended with translateHighLowRelativeToEye.wgsl, naniteClusterAbi.wgsl, naniteClusterDecode.wgsl,
// naniteArchLighting.wgsl, and naniteFeatureStyle.wgsl.
struct RasterFrame {
  previousRelativeViewProjection: mat4x4f,
  previousCameraHigh: vec4f,
  previousCameraLow: vec4f,
  // XY: current raster jitter, Z: HDR scale, W: 0/1/2 for invalid/stable/rebuilt.
  options: vec4f,
  // X: transformStride (previous transforms live at [X, 2*X)), Y: totalBins per phase, Z: frameSerial.
  frameInfo: vec4u,
}

@group(0) @binding(0) var<storage, read> chunkBank: array<u32>;
@group(0) @binding(1) var<storage, read> clusterDirectory: array<ClusterRecord>;
@group(0) @binding(2) var<storage, read> binnedRefs: array<vec2u>;
@group(0) @binding(3) var<storage, read> binWords: array<u32>;
@group(0) @binding(4) var<storage, read> instances: array<InstanceRecord>;
@group(0) @binding(5) var<storage, read> transforms: array<mat4x4f>;
@group(1) @binding(0) var<uniform> modelView: ModelView;
@group(2) @binding(0) var<uniform> rasterFrame: RasterFrame;
@group(2) @binding(1) var<storage, read> featureStyleArena: array<u32>;

struct RasterVertex {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) dynamicFlag: f32,
}

struct TemporalRasterVertex {
  @builtin(position) position: vec4f,
  @location(0) color: vec4f,
  @location(1) currentClip: vec4f,
  @location(2) previousClip: vec4f,
}

struct ClusterTemporalOutput {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
  @location(2) surface: vec2f,
}

// readBits / stripBit / stripIndexBits / decodeStripTriangle / readLocalPosition / readLocalNormal
// are prepended from common/naniteClusterDecode.wgsl.

fn shadeClusterArchitectural(
  litBase: vec4f,
  rawNormal: vec3f,
  localPos: vec3f,
  hdrScale: f32,
  isGlass: bool
) -> vec4f {
  let n = mzSafeNormal(rawNormal);
  let sunDir = mzArchSunDir();
  let fillDir = mzArchFillDir();
  let viewProxy = mzArchViewProxy();
  let ndl = max(dot(n, sunDir), 0.0);
  let ndf = max(dot(n, fillDir), 0.0);
  let hemi = 0.5 + 0.5 * clamp(n.z, -1.0, 1.0);

  if (isGlass) {
    // Low-E coated curtain-wall glass: double-sided symmetric daylight & sky-gradient reflection + crisp sun specular.
    let absNdl = abs(dot(n, sunDir));
    let absNdf = abs(dot(n, fillDir));
    let absNz = abs(n.z);
    let skyT = clamp(0.42 + 0.36 * absNz + 0.10 * sin(localPos.z * 0.22), 0.0, 1.0);
    let skyGrad = mix(vec3f(0.16, 0.32, 0.48), vec3f(0.46, 0.68, 0.88), skyT);
    let fresnel = 0.22 + 0.52 * pow(1.0 - abs(clamp(dot(n, viewProxy), -1.0, 1.0)), 2.4);
    let halfVec = normalize(sunDir + viewProxy);
    let sunSpec = pow(max(abs(dot(n, halfVec)), 0.0), 48.0) * 0.48;
    let glassLit = litBase.rgb * (0.72 + 0.34 * absNdl + 0.14 * absNdf) + (skyGrad * (fresnel * 0.50) + vec3f(1.0, 0.98, 0.94) * sunSpec) * hdrScale;
    let outAlpha = clamp(litBase.a + fresnel * 0.14, 0.0, 0.90);
    return vec4f(glassLit, outAlpha);
  }

  let sunTint = vec3f(1.06, 1.01, 0.94);
  let skyTint = vec3f(0.76, 0.85, 0.98);
  let groundTint = vec3f(0.58, 0.59, 0.62);
  let diffuseLight = mix(groundTint, skyTint, hemi) * 0.52 + sunTint * (ndl * 0.58) + skyTint * (ndf * 0.18);
  let halfVec = normalize(sunDir + viewProxy);
  let spec = pow(max(dot(n, halfVec), 0.0), 28.0) * 0.09;
  return vec4f(litBase.rgb * diffuseLight + sunTint * (spec * hdrScale), litBase.a);
}

fn clusterClip(instance: InstanceRecord, localPos: vec3f) -> vec4f {
  let relativeOrigin = translateHighLowRelativeToEye(
    instance.anchorHigh.xyz,
    instance.anchorLow.xyz,
    modelView.cameraHigh.xyz,
    modelView.cameraLow.xyz
  );
  return transforms[instance.info.x] * vec4f(localPos, 0.0) +
    modelView.relativeViewProjection * vec4f(relativeOrigin, 1.0);
}

fn clusterColor(instance: InstanceRecord) -> vec4f {
  return vec4f(instance.color.rgb * rasterFrame.options.z, instance.color.a);
}

fn fetchClusterItem(instance: u32, vertex: u32) -> vec2u {
  let bin = vertex >> 9u;
  return binnedRefs[binWords[bin] + instance];
}

@vertex
fn drawCluster(@builtin(instance_index) instance: u32, @builtin(vertex_index) vertex: u32) -> RasterVertex {
  let corner = vertex & 511u;
  let item = fetchClusterItem(instance, vertex);
  let clusterSlot = item.x & 0x7fffffffu;
  let rec = clusterDirectory[clusterSlot];
  let hdr0 = chunkBank[rec.chunkWordOffset];
  let triCount = (hdr0 >> 9u) & 0xffu;
  if (corner >= triCount * 3u) {
    return RasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4f(0.0), 0.0);
  }
  let inst = instances[item.y];
  let stripWordOffset = chunkBank[rec.chunkWordOffset + 7u];
  let triIdx = corner / 3u;
  let tri = decodeClusterTriangle(hdr0, rec.chunkWordOffset + stripWordOffset, triCount, triIdx);
  let isGlassBin = (vertex >> 9u) >= rasterFrame.frameInfo.y * 2u;
  var styleOff = 0u;
  if (
    (inst.info.z & (NANITE_INST_FLAG_INSTANCE_STYLE | NANITE_INST_FLAG_FEATURE_STYLE | NANITE_INST_FLAG_MIXED_TRANSLUCENT)) != 0u
  ) {
    styleOff = resolveNaniteStyleOffset(
      inst.info.y,
      inst.info.z,
      inst.info.w,
      rec.featureMeta,
      rec.featureDataByteOffset,
      triIdx,
      tri.x
    );
    let keep = select(
      isNaniteStyleOpaqueDrawable(inst.info.z, styleOff),
      isNaniteStyleGlassDrawable(inst.info.z, inst.color.a, styleOff),
      isGlassBin
    );
    if (!keep) {
      return RasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4f(0.0), 0.0);
    }
  }
  let localV = tri[corner - triIdx * 3u];
  let rawLocalPos = readLocalPosition(rec.chunkWordOffset, hdr0, localV);
  let localNorm = readLocalNormal(rec.chunkWordOffset, hdr0, localV);
  let localPos = applyNaniteFeatureTransform(
    inst.info.z,
    inst.info.w,
    rec.featureMeta,
    rec.featureDataByteOffset,
    triIdx,
    tri.x,
    rawLocalPos,
    false
  );
  var dynamicFlag = 0.0;
  if (isGlassBin && (inst.info.z & NANITE_INST_FLAG_FEATURE_TRANSFORM) != 0u) {
    let prevLocalPos = applyNaniteFeatureTransform(
      inst.info.z,
      inst.info.w,
      rec.featureMeta,
      rec.featureDataByteOffset,
      triIdx,
      tri.x,
      rawLocalPos,
      true
    );
    let deltaPos = localPos - prevLocalPos;
    if (dot(deltaPos, deltaPos) > 1e-6) {
      dynamicFlag = 1.0;
    }
  }
  let styledColor = evaluateNaniteStyleColor(inst.color, styleOff, rasterFrame.options.z);
  let isYUp = (inst.info.z & NANITE_INST_FLAG_Y_UP) != 0u;
  return RasterVertex(
    clusterClip(inst, localPos),
    shadeClusterArchitectural(
      styledColor,
      mzArchToZUp(localNorm, isYUp),
      mzArchToZUp(localPos, isYUp),
      rasterFrame.options.z,
      isGlassBin
    ),
    dynamicFlag
  );
}

@fragment
fn shadeCluster(input: RasterVertex) -> @location(0) vec4f {
  return input.color;
}

@vertex
fn drawTemporalCluster(
  @builtin(instance_index) instance: u32,
  @builtin(vertex_index) vertex: u32
) -> TemporalRasterVertex {
  let corner = vertex & 511u;
  let item = fetchClusterItem(instance, vertex);
  let newlySelected = (item.x & 0x80000000u) != 0u;
  let clusterSlot = item.x & 0x7fffffffu;
  let rec = clusterDirectory[clusterSlot];
  let hdr0 = chunkBank[rec.chunkWordOffset];
  let triCount = (hdr0 >> 9u) & 0xffu;
  if (corner >= triCount * 3u) {
    return TemporalRasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));
  }
  let inst = instances[item.y];
  let stripWordOffset = chunkBank[rec.chunkWordOffset + 7u];
  let triIdx = corner / 3u;
  let tri = decodeClusterTriangle(hdr0, rec.chunkWordOffset + stripWordOffset, triCount, triIdx);
  var styleOff = 0u;
  var styleDirty = false;
  if (
    (inst.info.z & (NANITE_INST_FLAG_INSTANCE_STYLE | NANITE_INST_FLAG_FEATURE_STYLE | NANITE_INST_FLAG_MIXED_TRANSLUCENT)) != 0u
  ) {
    styleOff = resolveNaniteStyleOffset(
      inst.info.y,
      inst.info.z,
      inst.info.w,
      rec.featureMeta,
      rec.featureDataByteOffset,
      triIdx,
      tri.x
    );
    if (!isNaniteStyleOpaqueDrawable(inst.info.z, styleOff)) {
      return TemporalRasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));
    }
    if (styleOff != 0u && rasterFrame.frameInfo.z != 0u) {
      styleDirty = featureStyleArena[styleOff + 10u] == rasterFrame.frameInfo.z;
    }
  }
  let localV = tri[corner - triIdx * 3u];
  let rawLocalPos = readLocalPosition(rec.chunkWordOffset, hdr0, localV);
  let localNorm = readLocalNormal(rec.chunkWordOffset, hdr0, localV);
  let currLocalPos = applyNaniteFeatureTransform(
    inst.info.z,
    inst.info.w,
    rec.featureMeta,
    rec.featureDataByteOffset,
    triIdx,
    tri.x,
    rawLocalPos,
    false
  );
  let clip = clusterClip(inst, currLocalPos);
  var prior = vec4f(0.0);
  if (!styleDirty && rasterFrame.options.w > 0.0) {
    let prevLocalPos = applyNaniteFeatureTransform(
      inst.info.z,
      inst.info.w,
      rec.featureMeta,
      rec.featureDataByteOffset,
      triIdx,
      tri.x,
      rawLocalPos,
      true
    );
    let relativeOrigin = translateHighLowRelativeToEye(
      inst.anchorHigh.xyz,
      inst.anchorLow.xyz,
      rasterFrame.previousCameraHigh.xyz,
      rasterFrame.previousCameraLow.xyz
    );
    prior = transforms[rasterFrame.frameInfo.x + inst.info.x] * vec4f(prevLocalPos, 0.0) +
      rasterFrame.previousRelativeViewProjection * vec4f(relativeOrigin, 1.0);
  }
  let styledColor = evaluateNaniteStyleColor(inst.color, styleOff, rasterFrame.options.z);
  let isYUp = (inst.info.z & NANITE_INST_FLAG_Y_UP) != 0u;
  return TemporalRasterVertex(
    clip,
    shadeClusterArchitectural(
      styledColor,
      mzArchToZUp(localNorm, isYUp),
      mzArchToZUp(currLocalPos, isYUp),
      rasterFrame.options.z,
      false
    ),
    clip,
    prior
  );
}

@fragment
fn shadeTemporalCluster(input: TemporalRasterVertex) -> ClusterTemporalOutput {
  var output = ClusterTemporalOutput(input.color, vec2f(0.0), vec2f(input.position.z, -1.0));
  if (input.currentClip.w > 0.0 && input.previousClip.w > 0.0) {
    let current = input.currentClip.xy / input.currentClip.w;
    let previous = input.previousClip.xyz / input.previousClip.w;
    let currentUv = vec2f(current.x * 0.5 + 0.5, 0.5 - current.y * 0.5) - rasterFrame.options.xy;
    let previousUv = vec2f(previous.x * 0.5 + 0.5, 0.5 - previous.y * 0.5);
    if (
      all(previousUv >= vec2f(0.0)) &&
      all(previousUv <= vec2f(1.0)) &&
      previous.z > 0.0 &&
      previous.z <= 1.0
    ) {
      output.motion = clamp(previousUv - currentUv, vec2f(-2.0), vec2f(2.0));
      output.surface.y = previous.z;
    }
  }
  return output;
}
