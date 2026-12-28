// Terrain Nanite wireframe overlay fragment shader (cyan-mint lines synchronized with pixel-exact clip holes).

@group(0) @binding(1) var<storage, read> tnTiles: array<TerrainTileMeta>;
@group(0) @binding(4) var<uniform> tnMod: TerrainModifierUniforms;
@group(0) @binding(5) var tnModOperator: texture_2d_array<f32>;
@group(0) @binding(6) var tnModControl: texture_2d_array<f32>;

struct TerrainWireFragIn {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) @interpolate(flat) depthLvl: u32,
  @location(1) tileUv: vec2<f32>,
  @location(2) @interpolate(flat) tileSlot: u32,
}

/*TERRAIN_NANITE_OUTPUT_STRUCT*/

@fragment
fn main(input: TerrainWireFragIn) -> /*TERRAIN_NANITE_RETURN_TYPE*/ {
  if (tnMod.counts.y > 0u) {
    let origHL = tnTileOriginHL(input.tileSlot);
    let spanRad = tnTileSpanRad(input.tileSlot);
    let uv = clamp(input.tileUv, vec2<f32>(0.0), vec2<f32>(1.0));
    let ev = tmEvaluateModifiers(
      &tnMod,
      tnModOperator,
      tnModControl,
      origHL.x,
      origHL.y,
      origHL.z,
      origHL.w,
      spanRad.x,
      spanRad.y,
      uv.x,
      uv.y,
      0.0,
      true
    );
    if (ev.clipped != 0u) {
      discard;
    }
  }
  let _lvl = input.depthLvl;
  let wireScale = /*TERRAIN_NANITE_DEBUG_SCALE*/;
  let outColor = vec4<f32>(vec3<f32>(0.16, 0.92, 0.74) * wireScale, 1.0);
  /*TERRAIN_NANITE_RETURN_STMT*/
}
