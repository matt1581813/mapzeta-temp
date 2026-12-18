// MapZeta UrbanWind2D — Publish RGBA16F 256x256x1 (R=uEast*fw, G=uNorth*fw, B=buildingHeightM, A=fw).
struct Urban2DPubParams {
  dims: vec4u,
  step: vec4f,
  wind: vec4f,
  limits: vec4f,
}

@group(0) @binding(0) var<uniform> sp: Urban2DPubParams;
@group(0) @binding(1) var<storage, read> uPub: array<f32>;
@group(0) @binding(2) var<storage, read> vPub: array<f32>;
@group(0) @binding(3) var<storage, read> solidPub: array<u32>;
@group(0) @binding(4) var<storage, read> heightPub: array<f32>;
@group(0) @binding(5) var outTex2D: texture_storage_3d<rgba16float, write>;

fn c2Idx(x: u32, y: u32, n: u32) -> u32 { return y * n + x; }
fn u2Idx(x: u32, y: u32, n: u32) -> u32 { return y * (n + 1u) + x; }
fn v2Idx(x: u32, y: u32, n: u32) -> u32 { return y * n + x; }

@compute @workgroup_size(8, 8, 1)
fn publish2D(@builtin(global_invocation_id) gid: vec3u) {
  let n = sp.dims.x;
  if (gid.x >= n || gid.y >= n) { return; }
  let cid = c2Idx(gid.x, gid.y, n);
  let bldgH = heightPub[cid];
  if (solidPub[cid] != 0u) {
    textureStore(outTex2D, vec3u(gid.x, gid.y, 0u), vec4f(0.0, 0.0, bldgH, 0.0));
    return;
  }
  let uC = 0.5 * (uPub[u2Idx(gid.x, gid.y, n)] + uPub[u2Idx(gid.x + 1u, gid.y, n)]);
  let vC = 0.5 * (vPub[v2Idx(gid.x, gid.y, n)] + vPub[v2Idx(gid.x, gid.y + 1u, n)]);
  let safeU = select(0.0, uC, uC == uC && abs(uC) < 1e4);
  let safeV = select(0.0, vC, vC == vC && abs(vC) < 1e4);
  textureStore(outTex2D, vec3u(gid.x, gid.y, 0u), vec4f(safeU, safeV, bldgH, 1.0));
}
