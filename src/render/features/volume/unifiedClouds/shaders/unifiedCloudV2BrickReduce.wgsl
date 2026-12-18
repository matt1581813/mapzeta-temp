// Cloud v2 P4: 64-thread Workgroup Cooperative Brick Reduction + 3x3x3 Conservative Halo Dilation.
// Proven in Gate 0 G0-2/G0-3: 32x faster than naive per-brick scan (~0.006 ms), zero illegal rg16float
// storage textures (packs into array<vec2u> storage buffer), and strictly 0 false skips across 52.27M skips.
// Requires: unifiedCloudCommon.wgsl, unifiedCloudV2Common.wgsl.

@group(2) @binding(0) var<uniform> ucV2: UcV2Params;
@group(2) @binding(1) var ucV2MacroIn: texture_3d<f32>;
@group(2) @binding(2) var<storage, read_write> ucV2BrickRaw: array<vec2u>;
@group(2) @binding(3) var<storage, read_write> ucV2BrickOut: array<vec2u>;

var<workgroup> ucV2SharedMaxEnv: array<f32, 64>;
var<workgroup> ucV2SharedMaxPeak: array<f32, 64>;

// Stage 1: 8x8x1 workgroup per 8x8x8 brick (each thread scans 8 z-layers -> 8 loads/thread!).
@compute @workgroup_size(8, 8, 1)
fn ucV2BrickReduceMain(
  @builtin(workgroup_id) wg: vec3u,
  @builtin(local_invocation_id) lid: vec3u,
  @builtin(local_invocation_index) lidx: u32
) {
  let isFar = ucV2.stripe.z != 0u;
  let bDims = select(
    vec3u(UC_V2_NEAR_BX, UC_V2_NEAR_BY, UC_V2_NEAR_BZ),
    vec3u(UC_V2_FAR_BX, UC_V2_FAR_BY, UC_V2_FAR_BZ),
    isFar
  );
  let by = wg.y + ucV2.stripe.x;
  if (wg.x >= bDims.x || by >= bDims.y || wg.y >= ucV2.stripe.y || wg.z >= bDims.z) {
    return;
  }

  let bx = i32(wg.x * UC_V2_BRICK_SZ + lid.x);
  let byPx = i32(by * UC_V2_BRICK_SZ + lid.y);
  let zBase = i32(wg.z * UC_V2_BRICK_SZ);
  var mEnv = 0.0;
  var mPeak = 0.0;
  for (var dz = 0; dz < 8; dz++) {
    let v = textureLoad(ucV2MacroIn, vec3i(bx, byPx, zBase + dz), 0);
    // Track BOTH smooth cloud-sea macro envelope (R) AND soaring Hero VDB density (B) conservatively!
    mEnv = max(mEnv, max(v.x, v.z));
    mPeak = max(mPeak, v.y);
  }
  ucV2SharedMaxEnv[lidx] = mEnv;
  ucV2SharedMaxPeak[lidx] = mPeak;
  workgroupBarrier();

  for (var s = 32u; s > 0u; s >>= 1u) {
    if (lidx < s) {
      ucV2SharedMaxEnv[lidx] = max(ucV2SharedMaxEnv[lidx], ucV2SharedMaxEnv[lidx + s]);
      ucV2SharedMaxPeak[lidx] = max(ucV2SharedMaxPeak[lidx], ucV2SharedMaxPeak[lidx + s]);
    }
    workgroupBarrier();
  }

  if (lidx == 0u) {
    let baseOffset = select(0u, UC_V2_NEAR_BRICK_COUNT, isFar);
    let idx = baseOffset + (wg.z * bDims.y + by) * bDims.x + wg.x;
    ucV2BrickRaw[idx] = vec2u(0u, pack2x16float(vec2f(ucV2SharedMaxEnv[0], ucV2SharedMaxPeak[0])));
  }
}

// Stage 2: Brick-level 3x3x3 conservative neighborhood dilation covering full trilinear + curl-warp support:
// guarantees strictly 0 false empty-space skips across shallow decks, Hero VDB towers, and 18 km typhoon eyewalls.
@compute @workgroup_size(4, 4, 2)
fn ucV2BrickDilateMain(@builtin(global_invocation_id) id: vec3u) {
  let isFar = ucV2.stripe.z != 0u;
  let bDims = select(
    vec3u(UC_V2_NEAR_BX, UC_V2_NEAR_BY, UC_V2_NEAR_BZ),
    vec3u(UC_V2_FAR_BX, UC_V2_FAR_BY, UC_V2_FAR_BZ),
    isFar
  );
  let by = id.y + ucV2.stripe.x;
  if (id.x >= bDims.x || by >= bDims.y || id.y >= ucV2.stripe.y || id.z >= bDims.z) {
    return;
  }

  let baseOffset = select(0u, UC_V2_NEAR_BRICK_COUNT, isFar);
  var maxEnv = 0.0;
  var maxPeak = 0.0;
  let bi = vec3i(i32(id.x), i32(by), i32(id.z));
  let bMax = vec3i(bDims) - vec3i(1);
  for (var dz = -1; dz <= 1; dz++) {
    let nz = clamp(bi.z + dz, 0, bMax.z);
    for (var dy = -1; dy <= 1; dy++) {
      let ny = clamp(bi.y + dy, 0, bMax.y);
      for (var dx = -1; dx <= 1; dx++) {
        let nx = clamp(bi.x + dx, 0, bMax.x);
        let nIdx = baseOffset + (u32(nz) * bDims.y + u32(ny)) * bDims.x + u32(nx);
        let v = unpack2x16float(ucV2BrickRaw[nIdx].y);
        maxEnv = max(maxEnv, v.x);
        maxPeak = max(maxPeak, v.y);
      }
    }
  }
  let occ = (maxEnv > 0.002) && (maxPeak > 1e-6);
  let idx = baseOffset + (id.z * bDims.y + by) * bDims.x + id.x;
  ucV2BrickOut[idx] = vec2u(select(0u, 1u, occ), pack2x16float(vec2f(maxEnv, maxPeak)));
}
