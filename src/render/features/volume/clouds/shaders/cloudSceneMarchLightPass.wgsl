// P1 Two-Pass Decoupled Compute — Pass B: Compacted Post-March Representative-Point Lighting.
// Compiles strictly WITHOUT density march, 3D detail carving, or 3D DDA skipping; executes only on
// compacted cloud-hitting Queue 1 rays (zero sky threads, spatially coherent workgroups) and writes
// exact bit-identical premultiplied cloud radiance to `lcColorOut`.
// Appended to runtime march code in CloudScenePass.ts when `mode === 'lightQ1'`.

struct LcLightCtrlRo {
  wgX: u32,
  wgY: u32,
  wgZ: u32,
  rayCount: u32,
  slotCount: u32,
  pad: u32,
};

struct LcHitRay {
  pxPacked: u32,
  slotBaseCount: u32,
  alpha: f32,
  rgbScale: f32,
};

@group(3) @binding(0) var lcColorOut: texture_storage_2d<rgba16float, write>;
@group(3) @binding(1) var<storage, read> lcLightCtrlRo: LcLightCtrlRo;
@group(3) @binding(2) var<storage, read> lcHitRaysRo: array<LcHitRay>;
@group(3) @binding(3) var<storage, read> lcLightSlotsRo: array<LcLightSlot>;

@compute @workgroup_size(64)
fn lcLightCompactedMain(@builtin(global_invocation_id) gid: vec3u) {
  let rayIdx = gid.x;
  if (rayIdx >= lcLightCtrlRo.rayCount) {
    return;
  }
  let hdr = lcHitRaysRo[rayIdx];
  let px = vec2i(i32(hdr.pxPacked & 0xFFFFu), i32(hdr.pxPacked >> 16u));
  let slotBase = hdr.slotBaseCount >> 3u;
  let nPlaces = hdr.slotBaseCount & 7u;
  let posXy = vec2f(px) + vec2f(0.5);
  let uv = posXy * lc.viewport.zw;
  let dir = lcPixelDir(posXy);
  let sun = normalize(select(lc.moonDirLux.xyz, lc.sunDirLux.xyz, lc.sunDirLux.w > 0.0));
  let mu = clamp(dot(dir, sun), -1.0, 1.0);
  let phases = vec4f(lcDualHg(mu, 1.0), lcDualHg(mu, 0.51), lcDualHg(mu, 0.26), lcDualHg(mu, 0.13));
  let extinction = lcCloudExtinctionCoeff();
  let rimScale = lcBuildRayRimScale(dir, sun);

  var front = vec4f(0.0);
  var back = vec4f(0.0);
  var moments = vec2f(0.0);
  for (var k = 0u; k < nPlaces; k++) {
    let at = lcLightSlotsRo[slotBase + k];
    let rh = unpack2x16float(at.rhoHCol);
    let tf = unpack2x16float(at.transFoot);
    let light = lcRadianceFast(
      dir * at.s, rh.x, rh.y, tf.y, -dir, sun, phases, extinction, tf.x, at.s, rimScale, at.w
    );
    let split = smoothstep(14000.0, 22000.0, at.s);
    let value = vec4f(light, 1.0) * at.w;
    front += value * (1.0 - split);
    back += value * split;
    moments += vec2f(1.0 - split, split) * (at.s * at.w);
  }

  let rgb = lcAerialBucket(front, moments.x, dir, uv) + lcAerialBucket(back, moments.y, dir, uv);
  let outRgbRaw = rgb * hdr.rgbScale;
  let finR = (bitcast<vec3u>(outRgbRaw) & vec3u(0x7f800000u)) != vec3u(0x7f800000u);
  let outCol = select(
    vec4f(0.0),
    vec4f(clamp(outRgbRaw, vec3f(0.0), vec3f(50000.0)), clamp(hdr.alpha, 0.0, 1.0)),
    all(finR)
  );
  textureStore(lcColorOut, px, outCol);
}
