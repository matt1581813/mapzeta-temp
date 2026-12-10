// Resident BANK indices address this BANK's original tightly packed f32 positions.
struct Placement { color: vec4f, anchorHigh: vec4f, anchorLow: vec4f, projection: vec4u }
struct ModelView { relativeViewProjection: mat4x4f, cameraHigh: vec4f, cameraLow: vec4f }
struct RasterFrame {
  previousRelativeViewProjection: mat4x4f,
  previousCameraHigh: vec4f,
  previousCameraLow: vec4f,
  // XY is current raster jitter, Z is HDR scale, W is 0/1/2 for invalid/stable/rebuilt.
  options: vec4f,
}
@group(0) @binding(0) var<storage, read> positions: array<f32>;
@group(0) @binding(1) var<storage, read> indices: array<u32>;
@group(0) @binding(2) var<storage, read> references: array<vec2u>;
@group(0) @binding(3) var<storage, read> binWords: array<u32>;
@group(0) @binding(4) var<storage, read> placements: array<Placement>;
@group(0) @binding(5) var<storage, read> projections: array<mat4x4f>;
@group(0) @binding(6) var<storage, read> previousProjections: array<mat4x4f>;
@group(1) @binding(0) var<uniform> modelView: ModelView;
@group(2) @binding(0) var<uniform> rasterFrame: RasterFrame;

struct RasterVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) color: vec4f,
}

fn clusterReference(instance: u32, vertex: u32) -> vec2u {
  let bin = (vertex & 0x7fffffffu) >> 9u;
  var address = binWords[2u + bin * 3u] + instance;
  // Recovery instances follow the main-pass records in the same bin. Bit 31 selects that range.
  if ((vertex & 0x80000000u) != 0u) {
    let binCount = (arrayLength(&binWords) - 1u) / 3u;
    address += references[arrayLength(&references) - binCount + bin].x;
  }
  return references[address];
}

fn clusterPosition(first: u32, corner: u32) -> vec3f {
  let source = indices[first + corner] * 3u;
  return vec3f(positions[source], positions[source + 1u], positions[source + 2u]);
}

fn clusterClip(placement: Placement, position: vec3f) -> vec4f {
  let relativeOrigin = translateHighLowRelativeToEye(
    placement.anchorHigh.xyz, placement.anchorLow.xyz, modelView.cameraHigh.xyz, modelView.cameraLow.xyz
  );
  return projections[placement.projection.x] * vec4f(position, 0.0) +
    modelView.relativeViewProjection * vec4f(relativeOrigin, 1.0);
}

fn clusterColor(placement: Placement) -> vec4f {
  return vec4f(placement.color.rgb * rasterFrame.options.z, placement.color.a);
}

@vertex
fn drawCluster(@builtin(instance_index) instance: u32, @builtin(vertex_index) vertex: u32) -> RasterVertex {
  let corner = vertex & 511u;
  let clusterDraw = clusterReference(instance, vertex);
  if (corner >= (clusterDraw.y & 255u) * 3u) {
    // Every unused triangle has three coincident vertices beyond the clip volume.
    return RasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4f(0.0));
  }
  let placement = placements[(clusterDraw.y & 0x7fffffffu) >> 8u];
  return RasterVertex(clusterClip(placement, clusterPosition(clusterDraw.x, corner)), clusterColor(placement));
}

@fragment
fn shadeCluster(input: RasterVertex) -> @location(0) vec4f {
  return input.color;
}

struct TemporalRasterVertex {
  @builtin(position) position: vec4f,
  @location(0) @interpolate(flat) color: vec4f,
  @location(1) currentClip: vec4f,
  @location(2) previousClip: vec4f,
}

@vertex
fn drawTemporalCluster(
  @builtin(instance_index) instance: u32, @builtin(vertex_index) vertex: u32
) -> TemporalRasterVertex {
  let corner = vertex & 511u;
  let clusterDraw = clusterReference(instance, vertex);
  if (corner >= (clusterDraw.y & 255u) * 3u) {
    return TemporalRasterVertex(vec4f(2.0, 0.0, 0.0, 1.0), vec4f(0.0), vec4f(0.0), vec4f(0.0));
  }
  let placement = placements[(clusterDraw.y & 0x7fffffffu) >> 8u];
  let local = clusterPosition(clusterDraw.x, corner);
  let clip = clusterClip(placement, local);
  var prior = vec4f(0.0);
  let newlySelected = (clusterDraw.y & 0x80000000u) != 0u;
  if (rasterFrame.options.w > 0.0 && (rasterFrame.options.w == 1.0 || !newlySelected)) {
    let relativeOrigin = translateHighLowRelativeToEye(
      placement.anchorHigh.xyz, placement.anchorLow.xyz,
      rasterFrame.previousCameraHigh.xyz, rasterFrame.previousCameraLow.xyz
    );
    prior = previousProjections[placement.projection.x] * vec4f(local, 0.0) +
      rasterFrame.previousRelativeViewProjection * vec4f(relativeOrigin, 1.0);
  }
  return TemporalRasterVertex(clip, clusterColor(placement), clip, prior);
}

struct ClusterTemporalOutput {
  @location(0) color: vec4f,
  @location(1) motion: vec2f,
  @location(2) surface: vec2f,
}

// Same top-left UV motion and Reverse-Z depth contract as temporalSurfaceFragment.wgsl.
@fragment
fn shadeTemporalCluster(input: TemporalRasterVertex) -> ClusterTemporalOutput {
  var output = ClusterTemporalOutput(input.color, vec2f(0.0), vec2f(input.position.z, -1.0));
  if (input.currentClip.w > 0.0 && input.previousClip.w > 0.0) {
    let current = input.currentClip.xy / input.currentClip.w;
    let previous = input.previousClip.xyz / input.previousClip.w;
    let currentUv = vec2f(current.x * 0.5 + 0.5, 0.5 - current.y * 0.5) - rasterFrame.options.xy;
    let previousUv = vec2f(previous.x * 0.5 + 0.5, 0.5 - previous.y * 0.5);
    if (all(previousUv >= vec2f(0.0)) && all(previousUv <= vec2f(1.0)) &&
        previous.z > 0.0 && previous.z <= 1.0) {
      output.motion = clamp(previousUv - currentUv, vec2f(-2.0), vec2f(2.0));
      output.surface.y = previous.z;
    }
  }
  return output;
}
