// P1 Two-Pass Decoupled Compute — Pass A: Pure Queue 1 Density March + Workgroup Slot Compaction.
// Compiles strictly WITHOUT `lcRadianceFast`, `lcEvalCloudRpnn`, `lcHeroDetailCarve`, or `lcAerialBucket`,
// eliminating lighting VGPR pressure across the 50..170-step volumetric density march and compacting active
// cloud rays into contiguous 2D-coherent chunks for Pass B (`lcLightCompactedMain`).
// Appended to runtime march code in CloudScenePass.ts when `mode === 'densityQ1'`.

struct LcLightCtrl {
  wgX: u32,
  wgY: u32,
  wgZ: u32,
  rayCount: atomic<u32>,
  slotCount: atomic<u32>,
  pad: u32,
};

struct LcHitRay {
  pxPacked: u32,
  slotBaseCount: u32,
  alpha: f32,
  rgbScale: f32,
};

@group(3) @binding(0) var lcColorOut: texture_storage_2d<rgba16float, write>;
@group(3) @binding(1) var lcDistOut: texture_storage_2d<r32float, write>;
@group(3) @binding(2) var lcCompleteOut: texture_storage_2d<rgba8unorm, write>;
@group(3) @binding(3) var<storage, read> lcTileList: array<u32>;
@group(3) @binding(4) var<storage, read_write> lcLightCtrl: LcLightCtrl;
@group(3) @binding(5) var<storage, read_write> lcHitRays: array<LcHitRay>;
@group(3) @binding(6) var<storage, read_write> lcLightSlots: array<LcLightSlot>;

override lcTileOffset: u32 = 0u;

var<workgroup> wgRayCount: atomic<u32>;
var<workgroup> wgSlotCount: atomic<u32>;
var<workgroup> wgGlobalRayBase: u32;
var<workgroup> wgGlobalSlotBase: u32;

@compute @workgroup_size(8, 8)
fn lcDensityQueue1Main(
  @builtin(workgroup_id) wgId: vec3u,
  @builtin(local_invocation_id) lid: vec3u
) {
  if (lid.x == 0u && lid.y == 0u) {
    atomicStore(&wgRayCount, 0u);
    atomicStore(&wgSlotCount, 0u);
  }
  workgroupBarrier();

  let packed = lcTileList[lcTileOffset + wgId.x];
  let tileOrigin = vec2u(packed & 0xFFFFu, packed >> 16u) * 16u;
  let bayer = lcBayerOffset(u32(lc.localUp.w));
  let px = tileOrigin + lid.xy * 2u + bayer;
  let inSize = vec2u(u32(lc.viewport.x + 0.5), u32(lc.viewport.y + 0.5));
  let inBounds = px.x < inSize.x && px.y < inSize.y;

  var places: array<LcLightSlot, 6>;
  var dens = LcDensitySummary(0u, 0.0, 1.0, 0.0, -1.0, 0.0, false);
  var localRay = 0u;
  var localSlot = 0u;

  if (inBounds) {
    let posXy = vec2f(px) + vec2f(0.5);
    let dir = lcPixelDir(posXy);
    let ray = lcViewRay(dir);
    if (lc.cloudWeather.x > 0.005 && (ray.s0.y > ray.s0.x || ray.s1.y > ray.s1.x)) {
      dens = lcTraceCloudDensity(dir, ray, false, 1e30, 1.0, posXy, &places);
    }
    if (dens.hitCloud) {
      textureStore(lcDistOut, vec2i(px), vec4f(dens.distM, 0.0, 0.0, 0.0));
      textureStore(lcCompleteOut, vec2i(px), vec4f(1.0, 0.0, LC_STATE_SAMPLED_CLOUD, 0.5));
      localRay = atomicAdd(&wgRayCount, 1u);
      localSlot = atomicAdd(&wgSlotCount, dens.nPlaces);
    } else {
      textureStore(lcColorOut, vec2i(px), vec4f(0.0));
      textureStore(lcDistOut, vec2i(px), vec4f(-1.0, 0.0, 0.0, 0.0));
      textureStore(lcCompleteOut, vec2i(px), vec4f(1.0, 0.0, LC_STATE_SAMPLED_EMPTY, 0.5));
    }
  }
  workgroupBarrier();

  if (lid.x == 0u && lid.y == 0u) {
    let rCnt = atomicLoad(&wgRayCount);
    let sCnt = atomicLoad(&wgSlotCount);
    if (rCnt > 0u) {
      wgGlobalRayBase = atomicAdd(&lcLightCtrl.rayCount, rCnt);
      wgGlobalSlotBase = atomicAdd(&lcLightCtrl.slotCount, sCnt);
    }
  }
  workgroupBarrier();

  if (dens.hitCloud) {
    let rayIdx = wgGlobalRayBase + localRay;
    let slotBase = wgGlobalSlotBase + localSlot;
    lcHitRays[rayIdx] = LcHitRay(
      (px.x & 0xFFFFu) | (px.y << 16u),
      (slotBase << 3u) | (dens.nPlaces & 7u),
      dens.alpha,
      dens.rgbScale
    );
    for (var k = 0u; k < dens.nPlaces; k++) {
      lcLightSlots[slotBase + k] = places[k];
    }
  }
}
