// MapZeta ClipmapWind3D — Publish L0 (z 0..79) or L1 (z 80..127) into 64x64x128 RGBA16F Z-Atlas.
// Converts local ENU MAC cell-centered velocity into world ECEF premultiplied by fluidWeight.

struct Clipmap3DPublishParams {
  // x=nx, y=ny, z=nz, w=zAtlasOffset (0 for L0, 80 for L1)
  dimsOffset: vec4u,
  // xyz=eastEcef, w=reserved
  east: vec4f,
  // xyz=northEcef, w=reserved
  north: vec4f,
  // xyz=upEcef, w=reserved
  up: vec4f,
}

@group(0) @binding(0) var<uniform> sp: Clipmap3DPublishParams;
@group(0) @binding(1) var<storage, read> uPub: array<f32>;
@group(0) @binding(2) var<storage, read> vPub: array<f32>;
@group(0) @binding(3) var<storage, read> wPub: array<f32>;
@group(0) @binding(4) var<storage, read> solidPub: array<u32>;
@group(0) @binding(5) var atlasOut: texture_storage_3d<rgba16float, write>;

fn c3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * nx + x; }
fn u3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * (nx + 1u) + x; }
fn v3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * (ny + 1u) + y) * nx + x; }
fn w3Idx(x: u32, y: u32, z: u32, nx: u32, ny: u32) -> u32 { return (z * ny + y) * nx + x; }

@compute @workgroup_size(4, 4, 4)
fn publishAtlas3D(@builtin(global_invocation_id) gid: vec3u) {
  let nx = sp.dimsOffset.x; let ny = sp.dimsOffset.y; let nz = sp.dimsOffset.z;
  if (gid.x >= nx || gid.y >= ny || gid.z >= nz) { return; }
  let zAtlas = sp.dimsOffset.w + gid.z;
  let cid = c3Idx(gid.x, gid.y, gid.z, nx, ny);
  if (solidPub[cid] != 0u) {
    textureStore(atlasOut, vec3u(gid.x, gid.y, zAtlas), vec4f(0.0, 0.0, 0.0, 0.0));
    return;
  }
  let uC = 0.5 * (uPub[u3Idx(gid.x, gid.y, gid.z, nx, ny)] + uPub[u3Idx(gid.x + 1u, gid.y, gid.z, nx, ny)]);
  let vC = 0.5 * (vPub[v3Idx(gid.x, gid.y, gid.z, nx, ny)] + vPub[v3Idx(gid.x, gid.y + 1u, gid.z, nx, ny)]);
  let wC = 0.5 * (wPub[w3Idx(gid.x, gid.y, gid.z, nx, ny)] + wPub[w3Idx(gid.x, gid.y, gid.z + 1u, nx, ny)]);
  let velEcef = sp.east.xyz * uC + sp.north.xyz * vC + sp.up.xyz * wC;
  let safeX = select(0.0, velEcef.x, velEcef.x == velEcef.x && abs(velEcef.x) < 1e4);
  let safeY = select(0.0, velEcef.y, velEcef.y == velEcef.y && abs(velEcef.y) < 1e4);
  let safeZ = select(0.0, velEcef.z, velEcef.z == velEcef.z && abs(velEcef.z) < 1e4);
  textureStore(atlasOut, vec3u(gid.x, gid.y, zAtlas), vec4f(safeX, safeY, safeZ, 1.0));
}
