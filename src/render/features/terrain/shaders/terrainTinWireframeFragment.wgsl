// Route B wireframe overlay fragment shader (synchronized with pixel-exact clip holes).

struct TerrainTinTileAnchor {
  anchorHighMinH: vec4<f32>,
  anchorLowMaxH: vec4<f32>,
  tileInfo: vec4<u32>,
  upRef: vec4<f32>,
  eastRef: vec4<f32>,
  northRef: vec4<f32>,
  rectOriginHL: vec4<f32>,
  rectSpan: vec4<f32>,
}

@group(0) @binding(1) var<storage, read> tinTiles: array<TerrainTinTileAnchor>;
@group(0) @binding(6) var<uniform> tinMod: TerrainModifierUniforms;
@group(0) @binding(7) var tinModOperator: texture_2d_array<f32>;
@group(0) @binding(8) var tinModControl: texture_2d_array<f32>;

struct TerrainTinWireFragIn {
  @builtin(position) clipPos: vec4<f32>,
  @location(0) @interpolate(flat) depthLvl: u32,
  @location(1) tileUv: vec2<f32>,
  @location(2) @interpolate(flat) tileSlot: u32,
}

/*TERRAIN_NANITE_OUTPUT_STRUCT*/

@fragment
fn main(input: TerrainTinWireFragIn) -> /*TERRAIN_NANITE_RETURN_TYPE*/ {
  if (tinMod.counts.y > 0u) {
    let tile = tinTiles[input.tileSlot];
    if (tile.rectSpan.x > 0.0 && tile.rectSpan.y > 0.0) {
      let uv = clamp(input.tileUv, vec2<f32>(0.0), vec2<f32>(1.0));
      let ev = tmEvaluateModifiers(
        &tinMod,
        tinModOperator,
        tinModControl,
        tile.rectOriginHL.x,
        tile.rectOriginHL.y,
        tile.rectOriginHL.z,
        tile.rectOriginHL.w,
        tile.rectSpan.x,
        tile.rectSpan.y,
        uv.x,
        uv.y,
        0.0,
        true
      );
      if (ev.clipped != 0u) {
        discard;
      }
    }
  }
  let _lvl = input.depthLvl;
  let wireScale = /*TERRAIN_NANITE_DEBUG_SCALE*/;
  let outColor = vec4<f32>(vec3<f32>(0.16, 0.92, 0.74) * wireScale, 1.0);
  /*TERRAIN_NANITE_RETURN_STMT*/
}
