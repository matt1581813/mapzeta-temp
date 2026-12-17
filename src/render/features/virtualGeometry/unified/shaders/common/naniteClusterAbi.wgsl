// Shared read-only Nanite cluster, instance, and camera view ABI structs (atomic-free, safe for all shader stages).
struct ClusterRecord {
  aabbMin: vec3f,
  chunkWordOffset: u32,
  aabbMax: vec3f,
  packedBankCounts: u32,
  ownerPageSlot: u32,
  pageLocalCluster: u32,
  featureMeta: u32,
  featureDataByteOffset: u32,
}

struct InstanceRecord {
  color: vec4f,
  anchorHigh: vec4f,
  anchorLow: vec4f,
  info: vec4u,
}

struct ModelView {
  relativeViewProjection: mat4x4f,
  cameraHigh: vec4f,
  cameraLow: vec4f,
}
